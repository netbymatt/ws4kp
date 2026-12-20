// zone outlines by state and zone type, for drawing warnings that are issued by zone
// writes datagenerators/output/zones/{state}-{type}.json, each a map of zone id to polygons
// usage: node datagenerators/zones.mjs [state ...]
// with no states listed every state that the radar map covers is generated

import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import pLimit from 'p-limit';
import getHttps from './https.mjs';
import allStates from './stations-states.mjs';

// the types of zone that alerts are issued for, matching the path of the zone urls in an alert
// (https://api.weather.gov/zones/{type}/{id}). forecast and fire zones both use the letter Z and their
// numbers can overlap, so each type has its own file
const TYPES = ['forecast', 'fire', 'county'];

// the radar map does not cover alaska and hawaii
const NOT_ON_MAP = ['AK', 'HI'];

const OUTPUT_DIR = './datagenerators/output/zones';

// zone outlines follow the coastline in great detail, far more than the radar map can show at about
// 0.012 degrees per pixel. points are snapped to a grid of this size and repeated points are dropped.
// neighboring zones share their border points, so after snapping a shared border is the same in both
// zones, which lets the borders between zones be found and removed when they are merged.
// this must match the snapping in server/scripts/modules/utils/zones.mjs
const GRID = 0.005;
// a ring with less area than this, in square degrees, is too small to see and is dropped. about one
// pixel on the radar map
const MIN_AREA = 0.00015;
// decimal places written for each coordinate, enough to hold a point on the grid exactly
const DECIMALS = 3;

// be nice to the api: a few requests at a time with a pause before each one
const limit = pLimit(5);
const REQUEST_INTERVAL = 500; // ms
const RETRIES = 3;

const get = (url) => limit(async () => {
	for (let attempt = 1; ; attempt += 1) {
		// eslint-disable-next-line no-await-in-loop
		await setTimeout(REQUEST_INTERVAL * attempt);
		try {
			// eslint-disable-next-line no-await-in-loop
			return JSON.parse(await getHttps(url));
		} catch (error) {
			if (attempt >= RETRIES) throw error;
			console.log(`Retrying ${url} (${error.message})`);
		}
	}
});

// geojson coordinates as a list of polygons, each [outline, hole, hole, ...]
const polygonsOf = (geometry) => {
	if (geometry?.type === 'Polygon') return [geometry.coordinates];
	if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
	if (geometry?.type === 'GeometryCollection') return geometry.geometries.flatMap(polygonsOf);
	return [];
};

// rounding removes the floating point error left by snapping, such as -123.64500000000001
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

// all the zones of one type in a state, written to one file
const generate = async (state, type) => {
	const list = await get(`https://api.weather.gov/zones?type=${type}&area=${state}`);
	const ids = (list.features ?? []).map((feature) => feature.properties.id).sort();
	console.log(`${state}-${type}: ${ids.length} zones`);

	const zones = {};
	const missing = [];
	await Promise.all(ids.map(async (id) => {
		try {
			const zone = await get(`https://api.weather.gov/zones/${type}/${id}`);
			const polygons = snapZone(zone.geometry);
			if (polygons.length > 0) {
				zones[id] = polygons;
			} else {
				missing.push(id);
			}
		} catch (error) {
			console.log(`${state}-${type}: unable to get ${id} (${error.message})`);
			missing.push(id);
		}
	}));

	// sorted so the file only changes when the zones do
	const sorted = Object.fromEntries(Object.keys(zones).sort().map((id) => [id, zones[id]]));
	const output = {
		state,
		type,
		generated: new Date().toISOString(),
		zones: sorted,
	};
	const fileName = `${OUTPUT_DIR}/${state}-${type}.json`;
	const json = JSON.stringify(output);
	await writeFile(fileName, json);
	const points = Object.values(sorted).flat(3).length;
	console.log(`${fileName}: ${Object.keys(sorted).length} zones, ${points} points, ${json.length} bytes${missing.length > 0 ? `, no outline for ${missing.sort().join(', ')}` : ''}`);
	return missing.length;
};

const requested = process.argv.slice(2).map((state) => state.toUpperCase());
const states = requested.length > 0 ? requested : allStates.filter((state) => !NOT_ON_MAP.includes(state));

await mkdir(OUTPUT_DIR, { recursive: true });
let failures = 0;
// one state at a time, the requests within a state are limited above
// eslint-disable-next-line no-restricted-syntax
for (const state of states) {
	// eslint-disable-next-line no-await-in-loop
	const results = await Promise.all(TYPES.map((type) => generate(state, type).catch((error) => {
		console.log(`${state}-${type}: failed (${error.message})`);
		return 1;
	})));
	failures += results.reduce((sum, count) => sum + count, 0);
}
if (failures > 0) {
	console.log(`${failures} zones or files could not be generated`);
	process.exitCode = 1;
}
