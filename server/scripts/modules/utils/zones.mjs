// outlines of the forecast, fire and county zones that some alerts are issued for, and a way to merge
// the zones of an alert into one outline. outlines are kept in IndexedDB so they last between visits,
// they seldom change and the same zones are in the alerts on every refresh

import { safeJson } from './fetch.mjs';
import { debugFlag } from './debug.mjs';

const DB_NAME = 'ws4kp-zones';
const DB_VERSION = 1;
const STORE = 'zones';

// the most zones kept, those used least recently are removed first
const MAX_ZONES = 500;
// a zone fetched longer ago than this is requested again, zone boundaries are revised now and then
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
// the time a zone was last used is only written when it is older than this, so a zone that is shown on
// every refresh is not written every minute
const USED_RESOLUTION = 24 * 60 * 60 * 1000;
// the number of zones requested at the same time
const MAX_REQUESTS = 6;

// zone outlines follow the coastline in great detail, far more than the radar map can show at about
// 0.012 degrees per pixel. points are snapped to a grid of this size and repeated points are dropped.
// neighboring zones share their border points, so after snapping a shared border is the same in both
// zones, which is what lets mergePolygons find and remove it
const GRID = 0.005;
// a ring with less area than this, in square degrees, is too small to see and is dropped. about one
// pixel on the radar map
const MIN_AREA = 0.00015;

// geojson coordinates as a list of polygons, each [outline, hole, hole, ...]
const polygonsOf = (geometry) => {
	if (geometry?.type === 'Polygon') return [geometry.coordinates];
	if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
	if (geometry?.type === 'GeometryCollection') return geometry.geometries.flatMap(polygonsOf);
	return [];
};

const snap = (value) => Math.round(value / GRID) * GRID;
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

// the database, or null when IndexedDB is not available. zones are then requested on every refresh
let database;
const openDatabase = () => {
	database ??= new Promise((resolve) => {
		try {
			const open = indexedDB.open(DB_NAME, DB_VERSION);
			open.onupgradeneeded = () => {
				const store = open.result.createObjectStore(STORE, { keyPath: 'url' });
				store.createIndex('used', 'used');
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

// run work on the zone store in a transaction, resolves when the transaction is complete
const transaction = (db, mode, work) => new Promise((resolve, reject) => {
	const tx = db.transaction(STORE, mode);
	work(tx.objectStore(STORE));
	tx.oncomplete = () => resolve();
	tx.onerror = () => reject(tx.error);
	tx.onabort = () => reject(tx.error);
});

// the stored records for a list of urls as a map of url to record
const readZones = async (db, urls) => {
	const records = new Map();
	await transaction(db, 'readonly', (store) => {
		urls.forEach((url) => {
			const request = store.get(url);
			request.onsuccess = () => {
				if (request.result) records.set(url, request.result);
			};
		});
	});
	return records;
};

// store records, then remove the least recently used zones over the limit. callbacks rather than
// promises, so the requests that follow are made while the transaction is still active
const writeZones = (db, records) => transaction(db, 'readwrite', (store) => {
	records.forEach((record) => store.put(record));
	const count = store.count();
	count.onsuccess = () => {
		let excess = count.result - MAX_ZONES;
		if (excess <= 0) return;
		const cursor = store.index('used').openCursor();
		cursor.onsuccess = () => {
			if (!cursor.result || excess <= 0) return;
			cursor.result.delete();
			excess -= 1;
			cursor.result.continue();
		};
	};
});

// zone requests that are still running, so a zone that is asked for again while it loads is only requested once
const pending = new Map();
const fetchZone = (url) => {
	if (!pending.has(url)) {
		pending.set(url, safeJson(url, { retryCount: 1 })
			.then((zone) => (zone?.geometry ? snapZone(zone.geometry) : null))
			.finally(() => pending.delete(url)));
	}
	return pending.get(url);
};

const logFailure = (action, error) => {
	if (debugFlag('verbose-failures')) console.warn(`Zones: unable to ${action} stored zones (${error?.message})`);
};

// the snapped polygons for a list of zone urls as a map of url to polygons. a zone that can not be
// loaded is not in the map
const getZones = async (urls) => {
	const now = Date.now();
	const db = await openDatabase();
	const stored = db ? await readZones(db, urls).catch((error) => {
		logFailure('read', error);
		return new Map();
	}) : new Map();

	const zones = new Map();
	const writes = [];
	const queue = [];
	urls.forEach((url) => {
		const record = stored.get(url);
		if (record && now - record.fetched < MAX_AGE) {
			zones.set(url, record.polygons);
			if (now - record.used >= USED_RESOLUTION) writes.push({ ...record, used: now });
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

	// the zones are ready, storing them does not need to hold up the map
	if (db && writes.length > 0) writeZones(db, writes).catch((error) => logFailure('write', error));
	return zones;
};

export {
	getZones,
	mergePolygons,
	polygonsOf,
};
