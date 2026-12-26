import settings from '../settings.mjs';
import { OUTPUTSIZES } from '../utils/map-projection.mjs';

// the view for each display mode, and the largest of them, which sets the tile grid
const FINAL_SIZES = {
	standard: { width: 640, height: 367 },
	wide: { width: 854, height: 367 },
	portrait: { width: 640, height: 1024 },
};

// a copy is returned so callers can not modify the sizes above
const radarFinalSize = () => {
	if (settings.enhanced?.value) {
		if (settings.wide?.value) return { ...FINAL_SIZES.wide };
		if (settings.portrait?.value) return { ...FINAL_SIZES.portrait };
	}
	return { ...FINAL_SIZES.standard };
};

// the standard view, for anything that must not change with the display mode
export const RADAR_STANDARD_SIZE = Object.freeze({ ...FINAL_SIZES.standard });

export const TILE_SIZE = { x: 510, y: 320 };

// enough tiles to cover the largest view, plus one row and column for the shift that centres
// the user's location within tile 0
export const TILE_GRID = {
	x: Math.ceil(Math.max(...Object.values(FINAL_SIZES).map((size) => size.width)) / TILE_SIZE.x) + 1,
	y: Math.ceil(Math.max(...Object.values(FINAL_SIZES).map((size) => size.height)) / TILE_SIZE.y) + 1,
};

// the radar images come from the NCEP GeoServer as a WMS layer of the MRMS base reflectivity. the host
// can be replaced with OVERRIDE_RADAR_HOST, which must serve the same path and layer
export const RADAR_HOST = 'opengeo.ncep.noaa.gov';
export const RADAR_SERVICE_PATH = '/geoserver/conus/conus_bref_qcd/ows';
export const RADAR_LAYER = 'conus_bref_qcd';

// array indices for reference
export const PX = 0;
export const PY = 1;

export const TILE_COUNT = { x: 10, y: 10 };
export const TILE_FULL_SIZE = OUTPUTSIZES['radar-conus'];
export const RADAR_FINAL_SIZE = radarFinalSize;
// number of images in the radar loop, 13 at RADAR_IMAGE_SPACING covers 60 minutes. every caller of
// getRecentRadars() asks for this many so they share one cache, a caller asking for fewer would evict
// the images the others are still using
export const RADAR_IMAGE_COUNT = 13;
// minutes between the images in the loop. scans are published about every 2 minutes, the loop uses the
// scan closest to each step back from the newest one
export const RADAR_IMAGE_SPACING = 5;
