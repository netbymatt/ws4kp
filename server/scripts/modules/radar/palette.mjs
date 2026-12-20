// convert the colours of the NCEP radar images to the colours the radar has always been drawn in
//
// the NCEP images are coloured from a smooth ramp in 0.5 dBZ steps. the source raster holds only these
// colours, not the dBZ values, so the colour is turned back into dBZ by finding it on the ramp, and the
// dBZ is then put in one of the 5 dBZ bands of the classic radar colours

// points the NCEP ramp is interpolated between, as [dBZ, [R, G, B]]. measured by comparing NCEP images
// with the MRMS MergedBaseReflectivityQC data for the same scans, every colour between -32 and 53 dBZ
// matched exactly one dBZ value. 55 dBZ is extended from the red segment below it: storms that strong
// were not in the data the ramp was measured from
const RAMP_POINTS = [
	[-32, [121, 89, 163]],
	[-30, [132, 110, 144]],
	[-25, [141, 129, 128]],
	[-20, [150, 145, 83]],
	[-10, [210, 212, 180]],
	[-5, [176, 182, 180]],
	[0, [148, 155, 181]],
	[5, [99, 118, 168]],
	[10, [67, 94, 159]],
	[15, [94, 173, 207]],
	[20, [82, 214, 162]],
	[25, [14, 214, 20]],
	[30, [11, 136, 15]],
	[35, [9, 94, 9]],
	[40, [255, 226, 0]],
	[45, [255, 177, 0]],
	[50, [255, 0, 0]],
	[55, [177, 0, 0]],
];
const RAMP_STEP = 0.5;

// the classic colours, each from its dBZ up to the next band. below the first band is transparent.
// these are the colours the old n0r images were converted to, 50 and 55 dBZ shared a colour as did 60 and 65.
// the n0r images read higher than MRMS, by about 2.5 dBZ for light rain and 7.5 dBZ by 45 dBZ, so the
// bands start lower than the n0r level they are named for to keep the look of the old radar. the cutoffs
// cover the same area as the n0r level did, measured over 12 pairs of n0r and MRMS scans taken through a
// day. the old 60 dBZ level was seen too rarely to measure, it keeps the 10 dBZ offset of the 50 dBZ level
const BANDS = [
	[17.5, [49, 210, 22]], // n0r 20 dBZ
	[22, [0, 142, 0]], // n0r 25 dBZ
	[26, [20, 90, 15]], // n0r 30 dBZ
	[29, [10, 40, 10]], // n0r 35 dBZ
	[33.5, [196, 179, 70]], // n0r 40 dBZ
	[37.5, [190, 72, 19]], // n0r 45 dBZ
	[40, [171, 14, 14]], // n0r 50 and 55 dBZ
	[50, [115, 31, 4]], // n0r 60 and 65 dBZ
];

// a colour further than this from every point on the ramp is not part of the measured ramp. as
// everything up to 55 dBZ is on the ramp, those colours are the strongest storms and get the top band
const RAMP_TOLERANCE = 4;
const BEYOND_RAMP_DBZ = 60;

// every colour of the ramp, as [dBZ, R, G, B]
const rampColors = [];
for (let point = 0; point < RAMP_POINTS.length - 1; point += 1) {
	const [fromDbz, from] = RAMP_POINTS[point];
	const [toDbz, to] = RAMP_POINTS[point + 1];
	const steps = (toDbz - fromDbz) / RAMP_STEP;
	for (let step = 0; step < steps; step += 1) {
		const fraction = step / steps;
		rampColors.push([fromDbz + (step * RAMP_STEP), ...from.map((value, index) => Math.round(value + ((to[index] - value) * fraction)))]);
	}
}
rampColors.push([RAMP_POINTS.at(-1)[0], ...RAMP_POINTS.at(-1)[1]]);

// dBZ of a colour from the nearest colour on the ramp
const dbzOfColor = (r, g, b) => {
	let best = Infinity;
	let dbz = BEYOND_RAMP_DBZ;
	rampColors.forEach(([rampDbz, rampR, rampG, rampB]) => {
		const distance = ((r - rampR) ** 2) + ((g - rampG) ** 2) + ((b - rampB) ** 2);
		if (distance < best) {
			best = distance;
			dbz = rampDbz;
		}
	});
	return best <= RAMP_TOLERANCE ** 2 ? dbz : BEYOND_RAMP_DBZ;
};

// the classic colour for a dBZ value as [R, G, B, A]
const bandColor = (dbz) => {
	const band = BANDS.findLast(([bandDbz]) => dbz >= bandDbz);
	return band ? [...band[1], 255] : [0, 0, 0, 0];
};

// write order of the 4 bytes of a pixel in a Uint32Array view of ImageData depends on the platform
const packPixel = (() => {
	const bytes = new Uint8ClampedArray(4);
	const word = new Uint32Array(bytes.buffer);
	return (rgba) => {
		bytes.set(rgba);
		return word[0];
	};
})();

// the output pixel for each NCEP colour seen so far, keyed by the packed RGB value. an image only
// uses a couple of hundred colours so each one is looked up on the ramp just once
const lookup = new Map();
const TRANSPARENT = packPixel([0, 0, 0, 0]);

const outputPixel = (r, g, b) => {
	// eslint-disable-next-line no-bitwise
	const key = (r << 16) | (g << 8) | b;
	let pixel = lookup.get(key);
	if (pixel === undefined) {
		pixel = packPixel(bandColor(dbzOfColor(r, g, b)));
		lookup.set(key, pixel);
	}
	return pixel;
};

// convert NCEP image data to the classic colours in place
const recolorRadar = (imageData) => {
	const { data } = imageData;
	const pixels = new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
	for (let index = 0; index < pixels.length; index += 1) {
		const offset = index * 4;
		pixels[index] = data[offset + 3] === 0 ? TRANSPARENT : outputPixel(data[offset], data[offset + 1], data[offset + 2]);
	}
	return imageData;
};

export default recolorRadar;

export {
	dbzOfColor,
	bandColor,
};
