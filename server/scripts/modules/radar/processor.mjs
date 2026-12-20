import recolorRadar from './palette.mjs';
import createCanvas from '../utils/create-canvas.mjs';

// the image is requested at the size and position of the view, so it only needs its colours changed
const processRadar = async (radarBlob, radarFinalSize) => {
	// the colours are matched exactly, so the browser must not adjust them
	const bitmap = await createImageBitmap(radarBlob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
	const [canvas, context] = createCanvas(radarFinalSize);
	context.drawImage(bitmap, 0, 0, radarFinalSize.width, radarFinalSize.height);
	bitmap.close();

	const imageData = context.getImageData(0, 0, radarFinalSize.width, radarFinalSize.height);
	context.putImageData(recolorRadar(imageData), 0, 0);

	return canvas;
};

export default processRadar;
