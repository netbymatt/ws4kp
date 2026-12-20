import projectRadar from './projector.mjs';
import filterRadarNoise from './filter-noise.mjs';
import {
	RADAR_FULL_SIZE, RADAR_FINAL_SIZE, PX, PY,
} from './constants.mjs';
import createCanvas, { paintToCanvas } from '../utils/create-canvas.mjs';
import { debugFlag } from '../utils/debug.mjs';

const projectionCache = {
	key: null,
	rows: [],
};

// the source image is decoded at full size (6000x2600, about 62 MB as RGBA) so frames are processed
// one at a time rather than all at once, which keeps the peak memory to one frame's worth
let queue = Promise.resolve();

// process a single radar image and place it on the provided canvas
const processRadarNow = async (data) => {
	const {
		user,
		projection,
		radarBlob,
	} = data;
	const radarFinalSize = RADAR_FINAL_SIZE();

	// get the image

	// create the destination image
	const destData = new ImageData(radarFinalSize.width, radarFinalSize.height);

	// calculate the cache key from unique values for how the radar is drawn
	const cacheKey = `${user[PX].toFixed(0)}-${user[PY].toFixed(0)}-${radarFinalSize.width}x${radarFinalSize.height}`;

	// see if the cache key matches and if not invalidate the cache
	if (cacheKey !== projectionCache.key) {
		const started = performance.now();
		const previousKey = projectionCache.key;
		projectionCache.key = cacheKey;
		projectionCache.rows = projectRadar(projection, user);
		if (debugFlag('radar')) {
			console.log(`Radar: projection rows rebuilt for ${cacheKey} (was ${previousKey}) in ${Math.round(performance.now() - started)} ms`);
		}
	}

	// only the part of the source image that the view samples from is needed, find its bounds.
	// each row's source column is linear in x so the first and last columns bound it
	const { rows } = projectionCache;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	rows.forEach((row) => {
		const first = row.b | 0; // eslint-disable-line no-bitwise
		const last = ((radarFinalSize.width - 1) * row.m + row.b) | 0; // eslint-disable-line no-bitwise
		minX = Math.min(minX, first, last);
		maxX = Math.max(maxX, first, last);
		minY = Math.min(minY, row.sourceY);
		maxY = Math.max(maxY, row.sourceY);
	});
	const crop = {
		x: Math.max(0, minX),
		y: Math.max(0, minY),
	};
	crop.width = Math.min(RADAR_FULL_SIZE.width, maxX + 1) - crop.x;
	crop.height = Math.min(RADAR_FULL_SIZE.height, maxY + 1) - crop.y;

	// decode only that region of the radar image into a canvas of the same size
	const radarSourceBitmap = await createImageBitmap(radarBlob, crop.x, crop.y, crop.width, crop.height);
	const [, sourceCtx] = createCanvas(crop);
	sourceCtx.drawImage(radarSourceBitmap, 0, 0);
	radarSourceBitmap.close();
	const sourceData = sourceCtx.getImageData(0, 0, crop.width, crop.height);

	// loop through all destination pixels and lookup and get the inverse projected source data pixel
	for (let y = 0; y < radarFinalSize.height; y += 1) {
		const row = projectionCache.rows[y]; // faster than Math.floor();
		for (let x = 0; x < radarFinalSize.width; x += 1) {
			// project the dest pixel location to the source location
			// eslint-disable-next-line no-bitwise
			const sourceCol = (x * row.m + row.b) | 0; // not using row.xRegression saves a function call and closure on each pixel

			const sourceIndex = (((row.sourceY - crop.y) * crop.width) + (sourceCol - crop.x)) * 4;
			const destIndex = ((y * radarFinalSize.width) + x) * 4;

			// pass through the noise removal function which also makes black transparent
			const {
				R, G, B, A,
			} = filterRadarNoise(
				sourceData.data[sourceIndex],
				sourceData.data[sourceIndex + 1],
				sourceData.data[sourceIndex + 2],
			);

			// copy 4 data points [r,g,b,a]
			destData.data[destIndex] = R;
			destData.data[destIndex + 1] = G;
			destData.data[destIndex + 2] = B;
			destData.data[destIndex + 3] = A;
		}
	}

	// final copy to a dest canvas
	return paintToCanvas(destData);
};

const processRadar = (data) => {
	const result = queue.then(() => processRadarNow(data));
	// keep the queue going even if this frame fails
	queue = result.catch(() => {});
	return result;
};

export default processRadar;
