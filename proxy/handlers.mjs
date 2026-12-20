// Consolidated proxy handlers for all external API requests with caching

import cache from './cache.mjs';
import OVERRIDES from '../src/overrides.mjs';

// Weather.gov API proxy (catch-all for any Weather.gov API endpoint)
export const weatherProxy = async (req, res) => {
	await cache.handleRequest(req, res, 'https://api.weather.gov', {
		serviceName: 'Weather.gov',
		skipParams: ['u'],
	});
};

// Radar proxy for weather radar images
export const radarProxy = async (req, res) => {
	await cache.handleRequest(req, res, 'https://radar.weather.gov', {
		serviceName: 'Radar',
		skipParams: ['u'],
		encoding: 'binary', // Radar images are binary data
	});
};

// HRRR proxy for HRRR model data
export const hrrrProxy = async (req, res) => {
	await cache.handleRequest(req, res, 'https://hrrrzarr.s3.amazonaws.com', {
		serviceName: 'HRRR S3 bucket',
		skipParams: [],
		encoding: 'binary', // HRRR blobs are binary data
	});
};

// SPC (Storm Prediction Center) outlook proxy
export const outlookProxy = async (req, res) => {
	await cache.handleRequest(req, res, 'https://www.spc.noaa.gov', {
		serviceName: 'SPC Outlook',
		skipParams: ['u'],
	});
};

// Iowa State Mesonet proxy
export const mesonetProxy = async (req, res) => {
	// Determine if this is a binary file (images)
	const isBinary = req.path.match(/\.(png|jpg|jpeg|gif|webp|ico)$/i);

	await cache.handleRequest(req, res, 'https://mesonet.agron.iastate.edu', {
		serviceName: 'Iowa State Mesonet',
		skipParams: [], // No parameters to skip for Mesonet
		encoding: isBinary ? 'binary' : 'utf8', // Use binary encoding for images
	});
};

// NCEP GeoServer proxy for the radar images, the host can be replaced with OVERRIDE_RADAR_HOST
export const ncepRadarProxy = async (req, res) => {
	const radarHost = OVERRIDES.RADAR_HOST || 'opengeo.ncep.noaa.gov';

	await cache.handleRequest(req, res, `https://${radarHost}`, {
		serviceName: `NCEP radar (${radarHost})`,
		skipParams: [],
		// the images and the capabilities document share one path, binary passes both through unchanged
		encoding: 'binary',
	});
};

// Legacy forecast.weather.gov API proxy
export const forecastProxy = async (req, res) => {
	await cache.handleRequest(req, res, 'https://forecast.weather.gov', {
		serviceName: 'Forecast.weather.gov',
		skipParams: ['u'],
	});
};
