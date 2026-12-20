// the radar images: a WMS layer on the NCEP GeoServer, requested for just the area of the view
import { DateTime } from '../../vendor/auto/luxon.mjs';
import { text } from '../utils/fetch.mjs';
import {
	RADAR_HOST, RADAR_SERVICE_PATH, RADAR_LAYER, PX, PY,
} from './constants.mjs';

const radarHost = () => (typeof OVERRIDES !== 'undefined' && OVERRIDES?.RADAR_HOST) || RADAR_HOST;

const serviceUrl = (params) => {
	const url = new URL(`https://${radarHost()}${RADAR_SERVICE_PATH}`);
	Object.entries({ SERVICE: 'WMS', VERSION: '1.3.0', ...params }).forEach(([key, value]) => url.searchParams.set(key, value));
	return url;
};

// the scans that can be requested, oldest first, as { time, value } where value is the time as the
// server lists it and is used as is in the image request. the server keeps about two hours of scans.
// an image requested for a time outside of the list comes back empty rather than as an error, so
// only times from the list are requested
const getScanTimes = async () => {
	const xml = await text(serviceUrl({ REQUEST: 'GetCapabilities' }));
	if (!xml) throw new Error('Radar capabilities request was aborted');

	const doc = new DOMParser().parseFromString(xml, 'text/xml');
	const dimension = [...doc.getElementsByTagName('Dimension')].find((elem) => elem.getAttribute('name') === 'time');
	if (!dimension) throw new Error('Radar capabilities do not list any scan times');

	return dimension.textContent.split(',')
		.map((value) => ({ value: value.trim(), time: DateTime.fromISO(value.trim(), { zone: 'UTC' }) }))
		.filter((scan) => scan.time.isValid)
		.sort((a, b) => a.time - b.time);
};

// pick up to count scans for the loop: the newest scan, then the scan closest to each step of
// spacing minutes back from it. a step with no scan within half the spacing is left out
const pickScans = (scans, count, spacing) => {
	const newest = scans.at(-1);
	if (!newest) return [];
	const halfSpacing = (spacing * 60_000) / 2;

	const picked = [];
	for (let step = 0; step < count; step += 1) {
		const target = newest.time.minus({ minutes: spacing * step });
		let closest = null;
		scans.forEach((scan) => {
			const difference = Math.abs(scan.time - target);
			if (difference <= halfSpacing && !picked.includes(scan) && (!closest || difference < Math.abs(closest.time - target))) closest = scan;
		});
		if (closest) picked.push(closest);
	}

	return picked.sort((a, b) => a.time - b.time);
};

// the view's corners in web mercator (EPSG:3857). the base map is ellipsoidal mercator rather than
// the spherical mercator of EPSG:3857, but with the corners matched the rows between them are within
// 0.15 pixels even in the tallest (portrait) view, so the image is used as is without re-projecting
const viewBounds = (user, projection, radarFinalSize) => {
	const [west, north] = projection.inverse([user[PX] - (radarFinalSize.width / 2), user[PY] - (radarFinalSize.height / 2)]);
	const [east, south] = projection.inverse([user[PX] + (radarFinalSize.width / 2), user[PY] + (radarFinalSize.height / 2)]);
	const [minX, minY] = proj4('EPSG:4326', 'EPSG:3857', [west, south]);
	const [maxX, maxY] = proj4('EPSG:4326', 'EPSG:3857', [east, north]);
	return [minX, minY, maxX, maxY].map(Math.round);
};

// the image of one scan covering the bounds at the size of the view
const imageUrl = (scan, bounds, radarFinalSize) => serviceUrl({
	REQUEST: 'GetMap',
	LAYERS: RADAR_LAYER,
	STYLES: '',
	CRS: 'EPSG:3857',
	BBOX: bounds.join(','),
	WIDTH: radarFinalSize.width,
	HEIGHT: radarFinalSize.height,
	FORMAT: 'image/png',
	TRANSPARENT: 'true',
	TIME: scan.value,
});

export {
	getScanTimes,
	pickScans,
	viewBounds,
	imageUrl,
};
