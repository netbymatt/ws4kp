// outlines of the forecast, fire and county zones that some alerts are issued for, and a way to merge
// the zones of an alert into one outline.
// outlines come from a file per state and zone type, made by datagenerators/zones.mjs and served from
// data/zones/. a zone that is not in a file, or whose file can not be loaded, is requested from the api.
// both are kept in IndexedDB so they last between visits, outlines seldom change and the same zones
// are in the alerts on every refresh

import { json } from './fetch.mjs';
import { debugFlag } from './debug.mjs';

const DB_NAME = 'ws4kp-zones';
// version 1 kept api zones without rounding, they are not kept
const DB_VERSION = 2;
// zone files by key, such as OR-forecast
const FILES = 'files';
// zones requested from the api by url
const ZONES = 'zones';

// the most zone files and the most api zones kept, those used least recently are removed first
const MAX_FILES = 15;
const MAX_ZONES = 500;
// a zone or file fetched longer ago than this is requested again, zone boundaries are revised now and then
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
// the time a zone or file was last used is only written when it is older than this, so one that is
// shown on every refresh is not written every minute
const USED_RESOLUTION = 24 * 60 * 60 * 1000;
// a zone file that does not exist is not requested again for this long
const MISSING_RETRY = 60 * 60 * 1000;
// the number of zones requested from the api at the same time
const MAX_REQUESTS = 6;

// the state and type of zone from a zone url, https://api.weather.gov/zones/{type}/{state}{Z or C}{number}
const ZONE_URL = /\/zones\/(forecast|fire|county)\/(([A-Z]{2})[ZC]\d{3})$/;

// zone outlines follow the coastline in great detail, far more than the radar map can show at about
// 0.012 degrees per pixel. points are snapped to a grid of this size and repeated points are dropped.
// neighboring zones share their border points, so after snapping a shared border is the same in both
// zones, which is what lets mergePolygons find and remove it.
// this must match the snapping in datagenerators/zones.mjs
const GRID = 0.005;
// a ring with less area than this, in square degrees, is too small to see and is dropped. about one
// pixel on the radar map
const MIN_AREA = 0.00015;
// decimal places kept for each coordinate, enough to hold a point on the grid exactly
const DECIMALS = 3;

// geojson coordinates as a list of polygons, each [outline, hole, hole, ...]
const polygonsOf = (geometry) => {
	if (geometry?.type === 'Polygon') return [geometry.coordinates];
	if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
	if (geometry?.type === 'GeometryCollection') return geometry.geometries.flatMap(polygonsOf);
	return [];
};

// rounding removes the floating point error left by snapping, such as -123.64500000000001, and makes
// the points the same as those in the zone files
const snap = (value) => Number((Math.round(value / GRID) * GRID).toFixed(DECIMALS));
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];

// twice the signed area of a ring, positive when it runs counterclockwise
const signedArea = (ring) => ring.reduce((sum, point, index) => {
	const next = ring[(index + 1) % ring.length];
	return sum + ((point[0] * next[1]) - (next[0] * point[1]));
}, 0);

// a ring snapped to the grid, closed, without repeated points and running counterclockwise for an
// outline or clockwise for a hole. null when the ring is too small to see, such as a small island
const snapRing = (ring, isHole) => {
	const snapped = [];
	ring.forEach((point) => {
		const next = [snap(point[0]), snap(point[1])];
		if (snapped.length === 0 || !samePoint(snapped.at(-1), next)) snapped.push(next);
	});
	// open the ring while it is worked on
	if (snapped.length > 1 && samePoint(snapped[0], snapped.at(-1))) snapped.pop();
	if (snapped.length < 3) return null;

	const area = signedArea(snapped);
	if (Math.abs(area) / 2 < MIN_AREA) return null;
	if ((area > 0) === isHole) snapped.reverse();
	snapped.push(snapped[0]);
	return snapped;
};

// a zone's outline as snapped polygons, each [outline, hole, hole, ...]
const snapZone = (geometry) => polygonsOf(geometry)
	.map((rings) => rings.map((ring, index) => snapRing(ring, index > 0)))
	// a polygon whose outline is too small is dropped, a hole that is too small is left out
	.filter((rings) => rings[0])
	.map((rings) => rings.filter((ring) => ring));

// merge polygons that share borders into one outline. the borders between them are removed and what
// is left is returned as polygons of one ring each, outlines and holes alike, to be filled with the
// even-odd rule. polygons must come from snapZone, so outlines run counterclockwise, holes run
// clockwise and a shared border appears once in each direction
const mergePolygons = (polygons) => {
	const key = (point) => `${point[0]},${point[1]}`;

	// count each edge, an edge cancels one that runs the other way between the same points
	const edges = new Map();
	polygons.flat().forEach((ring) => {
		ring.slice(1).forEach((point, index) => {
			const from = ring[index];
			const reverse = `${key(point)}>${key(from)}`;
			if (edges.get(reverse)?.count > 0) {
				edges.get(reverse).count -= 1;
				return;
			}
			const forward = `${key(from)}>${key(point)}`;
			if (!edges.has(forward)) edges.set(forward, { from, to: point, count: 0 });
			edges.get(forward).count += 1;
		});
	});

	// the edges that are left by their starting point
	const outgoing = new Map();
	edges.forEach((edge) => {
		for (let i = 0; i < edge.count; i += 1) {
			const start = key(edge.from);
			if (!outgoing.has(start)) outgoing.set(start, []);
			outgoing.get(start).push(edge);
		}
	});

	// every point has as many edges in as out, so following the edges from any point leads back to it
	const rings = [];
	outgoing.forEach((list) => {
		while (list.length > 0) {
			const first = list.pop();
			const ring = [first.from, first.to];
			let next = outgoing.get(key(first.to))?.pop();
			while (next) {
				ring.push(next.to);
				next = samePoint(next.to, first.from) ? null : outgoing.get(key(next.to))?.pop();
			}
			if (ring.length >= 4) rings.push([ring]);
		}
	});
	return rings;
};

// the database, or null when IndexedDB is not available. zones are then loaded on every refresh
let database;
const openDatabase = () => {
	database ??= new Promise((resolve) => {
		try {
			const open = indexedDB.open(DB_NAME, DB_VERSION);
			open.onupgradeneeded = () => {
				const db = open.result;
				[...db.objectStoreNames].forEach((name) => db.deleteObjectStore(name));
				db.createObjectStore(FILES, { keyPath: 'key' }).createIndex('used', 'used');
				db.createObjectStore(ZONES, { keyPath: 'url' }).createIndex('used', 'used');
			};
			open.onsuccess = () => {
				// let a newer version of the page upgrade the database
				open.result.onversionchange = () => {
					open.result.close();
					database = null;
				};
				resolve(open.result);
			};
			open.onerror = () => resolve(null);
			open.onblocked = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
	return database;
};

// run work on a store in a transaction, resolves when the transaction is complete
const transaction = (db, storeName, mode, work) => new Promise((resolve, reject) => {
	const tx = db.transaction(storeName, mode);
	work(tx.objectStore(storeName));
	tx.oncomplete = () => resolve();
	tx.onerror = () => reject(tx.error);
	tx.onabort = () => reject(tx.error);
});

const logFailure = (action, error) => {
	if (debugFlag('verbose-failures')) console.warn(`Zones: unable to ${action} stored zones (${error?.message})`);
};

// the stored records for a list of keys as a map of key to record, empty when they can not be read
const readRecords = async (db, storeName, keys) => {
	const records = new Map();
	if (!db || keys.length === 0) return records;
	try {
		await transaction(db, storeName, 'readonly', (store) => {
			keys.forEach((key) => {
				const request = store.get(key);
				request.onsuccess = () => {
					if (request.result) records.set(key, request.result);
				};
			});
		});
	} catch (error) {
		logFailure('read', error);
	}
	return records;
};

// store records, then remove the least recently used over the limit. callbacks rather than promises,
// so the requests that follow are made while the transaction is still active. not awaited, the zones
// are ready and storing them does not need to hold up the map
const writeRecords = (db, storeName, records, max) => {
	if (!db || records.length === 0) return;
	transaction(db, storeName, 'readwrite', (store) => {
		records.forEach((record) => store.put(record));
		const count = store.count();
		count.onsuccess = () => {
			let excess = count.result - max;
			if (excess <= 0) return;
			const cursor = store.index('used').openCursor();
			cursor.onsuccess = () => {
				if (!cursor.result || excess <= 0) return;
				cursor.result.delete();
				excess -= 1;
				cursor.result.continue();
			};
		};
	}).catch((error) => logFailure('write', error));
};

// a stored record that is recent enough to use, and a copy to write back when its time used is out of date
const useRecord = (record, now) => {
	if (!record || now - record.fetched >= MAX_AGE) return { usable: false };
	return {
		usable: true,
		update: now - record.used >= USED_RESOLUTION ? { ...record, used: now } : null,
	};
};

// requests that are still running, so something that is asked for again while it loads is only requested once
const pending = new Map();
const once = (key, request) => {
	if (!pending.has(key)) pending.set(key, request().finally(() => pending.delete(key)));
	return pending.get(key);
};

// zone files that do not exist, by key, with the time they can be requested again
const missingFiles = new Map();

// the zones in a zone file as a map of zone id to polygons, or null when it can not be loaded
const fetchFile = (key) => once(`file:${key}`, async () => {
	if ((missingFiles.get(key) ?? 0) > Date.now()) return null;
	try {
		// relative, so it also works when the site is hosted under a subpath
		const file = await json(`data/zones/${key}.json`, { retryCount: 1 });
		return file?.zones ?? null;
	} catch (error) {
		// not every state may have files, don't ask for one that is not there on every refresh
		if (error.status === 404) missingFiles.set(key, Date.now() + MISSING_RETRY);
		return null;
	}
});

// a zone from the api as snapped polygons, or null when it can not be loaded
const fetchZone = (url) => once(`zone:${url}`, async () => {
	try {
		const zone = await json(url, { retryCount: 1 });
		return zone?.geometry ? snapZone(zone.geometry) : null;
	} catch {
		return null;
	}
});

// the zones used on the last call, so the zones of the warnings that are in effect are not read again
// on every refresh. only these are kept in memory
let recent = new Map();

// zones from the zone files, added to zones. returns the urls that were not found in a file
const fromFiles = async (db, urls, zones, now) => {
	// group the urls by the file they are in
	const byFile = new Map();
	const notInFile = [];
	urls.forEach((url) => {
		const match = url.match(ZONE_URL);
		if (!match) {
			notInFile.push(url);
			return;
		}
		const [, type, id, state] = match;
		const key = `${state}-${type}`;
		if (!byFile.has(key)) byFile.set(key, []);
		byFile.get(key).push({ url, id });
	});

	const stored = await readRecords(db, FILES, [...byFile.keys()]);
	const writes = [];
	await Promise.all([...byFile].map(async ([key, list]) => {
		const record = stored.get(key);
		const { usable, update } = useRecord(record, now);
		let fileZones = usable ? record.zones : null;
		if (update) writes.push(update);
		if (!fileZones) {
			fileZones = await fetchFile(key);
			if (fileZones) {
				writes.push({
					key, zones: fileZones, fetched: now, used: now,
				});
			} else {
				// an outdated file is better than none, it is requested again on the next refresh
				fileZones = record?.zones ?? null;
			}
		}

		list.forEach(({ url, id }) => {
			if (fileZones?.[id]) {
				zones.set(url, fileZones[id]);
			} else {
				notInFile.push(url);
			}
		});
	}));
	writeRecords(db, FILES, writes, MAX_FILES);

	return notInFile;
};

// zones from the api, added to zones
const fromApi = async (db, urls, zones, now) => {
	const stored = await readRecords(db, ZONES, urls);
	const writes = [];
	const queue = [];
	urls.forEach((url) => {
		const record = stored.get(url);
		const { usable, update } = useRecord(record, now);
		if (usable) {
			zones.set(url, record.polygons);
			if (update) writes.push(update);
		} else {
			queue.push(url);
		}
	});

	const worker = async () => {
		while (queue.length > 0) {
			const url = queue.shift();
			// eslint-disable-next-line no-await-in-loop
			const polygons = await fetchZone(url);
			if (polygons) {
				zones.set(url, polygons);
				writes.push({
					url, polygons, fetched: now, used: now,
				});
			} else if (stored.has(url)) {
				// an outdated outline is better than none, it is requested again on the next refresh
				zones.set(url, stored.get(url).polygons);
			}
		}
	};
	await Promise.all(Array.from({ length: MAX_REQUESTS }, worker));
	writeRecords(db, ZONES, writes, MAX_ZONES);
};

// the snapped polygons for a list of zone urls as a map of url to polygons. a zone that can not be
// loaded is not in the map
const getZones = async (urls) => {
	const now = Date.now();
	const zones = new Map();
	const needed = urls.filter((url) => {
		if (!recent.has(url)) return true;
		zones.set(url, recent.get(url));
		return false;
	});
	const fromMemory = zones.size;

	let fileCount = 0;
	let apiUrls = [];
	if (needed.length > 0) {
		const db = await openDatabase();
		apiUrls = await fromFiles(db, needed, zones, now);
		fileCount = zones.size - fromMemory;
		if (apiUrls.length > 0) await fromApi(db, apiUrls, zones, now);
	}

	if (debugFlag('zones')) {
		console.log(`Zones: ${urls.length} needed, ${fromMemory} in memory, ${fileCount} from zone files, ${zones.size - fromMemory - fileCount} from the api [${apiUrls.map((url) => url.split('/').at(-1)).join(', ')}], ${urls.length - zones.size} unavailable`);
	}

	recent = zones;
	return zones;
};

export {
	getZones,
	mergePolygons,
	polygonsOf,
};
