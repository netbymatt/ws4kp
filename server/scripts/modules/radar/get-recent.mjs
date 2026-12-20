import { RADAR_FINAL_SIZE, RADAR_IMAGE_SPACING } from './constants.mjs';
import {
	getScanTimes, pickScans, viewBounds, imageUrl,
} from './source.mjs';
import fetchImageBlob from '../utils/fetch-image-blob.mjs';
import rewriteUrl from '../utils/url-rewrite.mjs';
import processRadar from './processor.mjs';
import { debugFlag } from '../utils/debug.mjs';

// already processed cache
let processedRadars = [];

// get one scan's image for the view and process it
const loadImage = async (scan, user, projection, viewKey) => {
	// the processed image is only valid for the location and the view size it was rendered for
	const key = `${viewKey}-${scan.value}`;

	// check for pre-processed radar and return early
	const preProcessed = processedRadars.find((radar) => radar.key === key);
	if (preProcessed) {
		// set the used flag for cache cleaning
		preProcessed.used = true;
		if (debugFlag('radar')) {
			console.log(`Radar: ${scan.value} reused from the processed cache`);
		}
		return preProcessed;
	}

	const radarFinalSize = RADAR_FINAL_SIZE();
	const url = imageUrl(scan, viewBounds(user, projection, radarFinalSize), radarFinalSize);

	try {
		const started = performance.now();
		const radarBlob = await fetchImageBlob(rewriteUrl(url));
		// the server reports a bad request as an XML document, with a 200 status
		if (!radarBlob.type.startsWith('image/')) throw new Error(`not an image (${radarBlob.type}): ${(await radarBlob.text()).slice(0, 200)}`);

		const canvas = await processRadar(radarBlob, radarFinalSize);

		if (debugFlag('radar')) {
			console.log(`Radar: ${scan.value} fetched and processed in ${Math.round(performance.now() - started)} ms (${radarBlob.size} bytes)`);
		}

		// store the processed radar
		const radar = {
			key,
			timestamp: scan.time,
			canvas,
			used: true,
		};
		processedRadars.push(radar);
		return radar;
	} catch (error) {
		if (debugFlag('verbose-failures')) {
			console.warn(`Radar: ${url} unavailable (${error.message})`);
		}
		throw error;
	}
};

// a request that is still running, so displays asking for the same images at the same time share
// one download and one round of processing
let inFlight = null;

// get the (max) most recent radars, oldest first, about RADAR_IMAGE_SPACING minutes apart
// the canvases returned are shared between callers and the cache: a caller that puts one in the
// page owns its place there, any other caller must copy it
const getRecentRadars = (max, user, projection) => {
	// the processed images are rendered for one location and view size, both of which form the key
	const radarFinalSize = RADAR_FINAL_SIZE();
	const viewKey = `${user[0]}-${user[1]}-${radarFinalSize.width}x${radarFinalSize.height}`;

	const requestKey = `${viewKey}-${max}`;
	if (inFlight?.key === requestKey) return inFlight.promise;

	const promise = loadRecentRadars(max, user, projection, viewKey);
	const request = { key: requestKey, promise };
	inFlight = request;
	const clear = () => {
		if (inFlight === request) inFlight = null;
	};
	promise.then(clear, clear);
	return promise;
};

const loadRecentRadars = async (max, user, projection, viewKey) => {
	let scans;
	try {
		scans = pickScans(await getScanTimes(), max, RADAR_IMAGE_SPACING);
	} catch (error) {
		if (debugFlag('verbose-failures')) {
			console.warn(`Radar: unable to get the list of scans (${error.message})`);
		}
		return [];
	}

	if (debugFlag('radar')) {
		console.log(`Radar: requesting ${scans.length} of ${max} images [${scans.map((scan) => scan.value).join(', ')}], ${processedRadars.length} processed images cached`);
	}

	// reset the "used" flag on pre-processed radars
	// items that were not used during this process are deleted (either expired via time or change of location)
	processedRadars.forEach((radar) => {
		radar.used = false;
	});

	const imagePromises = await Promise.allSettled(scans.map((scan) => loadImage(scan, user, projection, viewKey)));

	const rejected = imagePromises.filter((image) => image.status === 'rejected');
	if (rejected.length > 0 && debugFlag('verbose-failures')) {
		console.warn(`Radar: ${rejected.length} of ${scans.length} images failed: ${[...new Set(rejected.map((image) => image.reason.message))].join('; ')}`);
	}

	// the scans were picked oldest first and keep that order
	const images = imagePromises
		.filter((image) => image.status === 'fulfilled')
		.map(({ value }) => ({ key: value.key, timestamp: value.timestamp, canvas: value.canvas }));

	// clean the pre processed cache
	const cachedBefore = processedRadars.length;
	processedRadars = processedRadars.filter((radar) => radar.used === true);

	if (debugFlag('radar')) {
		console.log(`Radar: ${images.length} of ${max} images ready [${images.map((image) => image.timestamp.toISO({ suppressMilliseconds: true })).join(', ')}], processed cache ${cachedBefore} -> ${processedRadars.length}`);
	}

	return images;
};

export default getRecentRadars;
