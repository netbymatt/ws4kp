// a radar server that stops responding would otherwise leave the request, and the display
// waiting on it, loading forever. the limit covers the whole download, not just the first byte
const IMAGE_TIMEOUT = 15_000;

// both fetch steps combined to allow for other image processing work to be done in parallel efficiently
const fetchImageBlob = async (url) => {
	const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT) });
	// test response
	if (!response.ok) throw new Error(`Unable to fetch radar error ${response.status} ${response.statusText} from ${response.url}`);
	// get the blob
	return response.blob();
};

export default fetchImageBlob;
