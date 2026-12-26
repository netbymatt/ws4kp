// map of the warnings in effect around the location, drawn over the radar base map
// only shown when at least one warning polygon falls inside the standard size map,
// whatever the display mode, so every mode shows the same warnings

import STATUS from './status.mjs';
import WeatherDisplay from './weatherdisplay.mjs';
import { registerDisplay } from './navigation.mjs';
import { safeJson } from './utils/fetch.mjs';
import { debugFlag } from './utils/debug.mjs';
import createCanvas from './utils/create-canvas.mjs';
import { StationInfo } from './utils/data-loader.mjs';
import setTiles from './radar/tiles.mjs';
import calcView from './radar/view.mjs';
import getRecentRadars from './radar/get-recent.mjs';
import { getZones, mergePolygons, polygonsOf } from './utils/zones.mjs';
import {
	RADAR_FINAL_SIZE, RADAR_STANDARD_SIZE, RADAR_IMAGE_COUNT, PX, PY,
} from './radar/constants.mjs';

// the warnings with a color of their own, most significant first. the order is used for the color key
// and to draw the most significant warning on top. storm-based warnings arrive with a polygon, the
// others are issued by zone and are drawn with the outlines of their zones. warnings that happen in
// different seasons or places can share a hue, they are seldom on the same map
const WARNING_TYPES = [
	{ event: 'Tornado Warning', label: 'Tornado', color: '#ff0000' },
	{ event: 'Severe Thunderstorm Warning', label: 'Severe T\'Storm', color: '#ffff00' },
	{ event: 'Flash Flood Warning', label: 'Flash Flood', color: '#00ff00' },
	{ event: 'Extreme Wind Warning', label: 'Extreme Wind', color: '#ff00ff' },
	{ event: 'Tsunami Warning', label: 'Tsunami', color: '#ff6347' },
	{ event: 'Storm Surge Warning', label: 'Storm Surge', color: '#b524f7' },
	{ event: 'Hurricane Warning', label: 'Hurricane', color: '#dc143c' },
	{ event: 'Typhoon Warning', label: 'Typhoon', color: '#dc143c' },
	{ event: 'Snow Squall Warning', label: 'Snow Squall', color: '#ffffff' },
	{ event: 'Blizzard Warning', label: 'Blizzard', color: '#ff4500' },
	{ event: 'Ice Storm Warning', label: 'Ice Storm', color: '#ee82ee' },
	{ event: 'Winter Storm Warning', label: 'Winter Storm', color: '#ff69b4' },
	{ event: 'Lake Effect Snow Warning', label: 'Lake Effect Snow', color: '#20b2aa' },
	{ event: 'Dust Storm Warning', label: 'Dust Storm', color: '#deb887' },
	{ event: 'Blowing Dust Warning', label: 'Blowing Dust', color: '#cd853f' },
	{ event: 'High Wind Warning', label: 'High Wind', color: '#daa520' },
	{ event: 'Tropical Storm Warning', label: 'Tropical Storm', color: '#f08080' },
	{ event: 'Special Marine Warning', label: 'Special Marine', color: '#ffa500' },
	{ event: 'Avalanche Warning', label: 'Avalanche', color: '#87cefa' },
	{ event: 'Flood Warning', label: 'Flood', color: '#00ffff' },
	{ event: 'Coastal Flood Warning', label: 'Coastal Flood', color: '#3cb371' },
	{ event: 'Lakeshore Flood Warning', label: 'Lakeshore Flood', color: '#3cb371' },
	{ event: 'High Surf Warning', label: 'High Surf', color: '#66cdaa' },
	{ event: 'Extreme Heat Warning', label: 'Extreme Heat', color: '#ff7f50' },
	{ event: 'Red Flag Warning', label: 'Red Flag', color: '#ff1493' },
	{ event: 'Extreme Cold Warning', label: 'Extreme Cold', color: '#1e90ff' },
	{ event: 'Hard Freeze Warning', label: 'Hard Freeze', color: '#9400d3' },
	{ event: 'Freeze Warning', label: 'Freeze', color: '#6495ed' },
];

// any other warning that arrives with a polygon takes one of these, in alphabetical order of the event
const OTHER_COLORS = ['#ff80c0', '#b080ff', '#c0c0c0'];

// the header has room for this many lines in the color key
const KEY_MAX = 6;

const OUTLINE_WIDTH = 3;
const FILL_OPACITY = 0.15;
// matches the defaults of the text-shadow mixin in shared/_utils.scss
const SHADOW_OFFSET = 3;
const SHADOW_OUTLINE = 1.5;

// alerts are requested by state. states are found from the observation stations inside the map,
// plus this many pixels around it to catch a state that has a corner in view but no station there
const STATE_MARGIN = 60;

// time between radar images
const RADAR_INTERVAL = 300_000;

// identifies a view by the user's position on the map and the size of the image, a radar image is
// only correct for the view it was drawn for
const viewKeyOf = ({ user, radarFinalSize }) => `${user[PX]}-${user[PY]}-${radarFinalSize.width}x${radarFinalSize.height}`;

const isWarning = (alert) => /\bWarning$/i.test(alert?.properties?.event ?? '');

// the states that have a station on or near the map
const statesInView = async ({ user, projection, radarFinalSize }, state) => {
	const reach = {
		x: (radarFinalSize.width / 2) + STATE_MARGIN,
		y: (radarFinalSize.height / 2) + STATE_MARGIN,
	};
	const states = new Set([state]);
	Object.values(await StationInfo).forEach((station) => {
		const position = projection.forward([station.lon, station.lat]);
		if (Math.abs(position[PX] - user[PX]) <= reach.x && Math.abs(position[PY] - user[PY]) <= reach.y) states.add(station.state);
	});
	return [...states].filter((code) => /^[A-Z]{2}$/.test(code ?? ''));
};

const fetchAlerts = (params, options) => {
	const url = new URL('https://api.weather.gov/alerts/active');
	url.searchParams.append('status', 'actual');
	Object.entries(params).forEach(([key, value]) => url.searchParams.append(key, value));
	return safeJson(url, options);
};

// all the warnings for the provided states with a polygon or the outlines of their zones, or null if
// the request failed
const getWarnings = async (states, stillWaiting) => {
	const [land, marine] = await Promise.all([
		fetchAlerts({ area: states.join(',') }, { retryCount: 3, stillWaiting }),
		// marine zones are not part of any state. special marine warnings are the only marine
		// warning issued with a polygon, and there are few enough to ask for all of them
		fetchAlerts({ event: 'Special Marine Warning' }, { retryCount: 1 }),
	]);
	if (!land) return null;

	const warnings = new Map();
	[...(land.features ?? []), ...(marine?.features ?? [])].forEach((alert) => {
		if (isWarning(alert)) warnings.set(alert.id, alert);
	});
	const all = [...warnings.values()];

	// a warning issued by zone has no polygon of its own. the zones of all the warnings of one type are
	// merged into one outline without the borders between them: a warning is often split into several
	// alerts for different zones, and they are drawn in the same color
	const zonesByEvent = new Map();
	all.filter((alert) => !alert.geometry).forEach((alert) => {
		const { event } = alert.properties;
		if (!zonesByEvent.has(event)) zonesByEvent.set(event, new Set());
		(alert.properties.affectedZones ?? []).forEach((url) => zonesByEvent.get(event).add(url));
	});

	// a zone that can not be loaded is left off the map, the rest of the warning is still shown
	const zones = await getZones([...new Set([...zonesByEvent.values()].flatMap((urls) => [...urls]))]);
	const byZone = [...zonesByEvent].map(([event, urls]) => ({
		properties: { event },
		geometry: {
			type: 'MultiPolygon',
			coordinates: mergePolygons([...urls].flatMap((url) => zones.get(url) ?? [])),
		},
	})).filter((warning) => warning.geometry.coordinates.length > 0);

	return [...all.filter((alert) => alert.geometry), ...byZone];
};

// clip a ring of [x, y] to the limits, what is left has fewer than 3 points when the ring is outside
const clipToLimits = (ring, limits) => [
	// axis, limit, true when the inside is the greater side
	[PX, limits.left, true],
	[PX, limits.right, false],
	[PY, limits.top, true],
	[PY, limits.bottom, false],
].reduce((points, [axis, limit, greater]) => {
	const inside = (point) => (greater ? point[axis] >= limit : point[axis] <= limit);
	const crossing = (a, b) => {
		const t = (limit - a[axis]) / (b[axis] - a[axis]);
		return [a[PX] + ((b[PX] - a[PX]) * t), a[PY] + ((b[PY] - a[PY]) * t)];
	};
	const result = [];
	points.forEach((point, index) => {
		const previous = points.at(index - 1);
		if (inside(point)) {
			if (!inside(previous)) result.push(crossing(previous, point));
			result.push(point);
		} else if (inside(previous)) {
			result.push(crossing(previous, point));
		}
	});
	return result;
}, ring);

// the warnings that have at least one polygon in the standard view, with those polygons in pixels of
// the view being shown. the standard view is always inside of the larger ones
const warningsInView = (alerts, { user, projection, radarFinalSize }, standard) => {
	const left = user[PX] - (radarFinalSize.width / 2);
	const top = user[PY] - (radarFinalSize.height / 2);
	const toView = (lonLat) => {
		const position = projection.forward(lonLat);
		return [position[PX] - left, position[PY] - top];
	};

	const { width, height } = standard.radarFinalSize;
	const limits = {
		left: standard.user[PX] - (width / 2) - left,
		right: standard.user[PX] + (width / 2) - left,
		top: standard.user[PY] - (height / 2) - top,
		bottom: standard.user[PY] + (height / 2) - top,
	};

	return alerts.map((alert) => ({
		event: alert.properties.event,
		polygons: polygonsOf(alert.geometry)
			.map((rings) => rings.map((ring) => ring.map(toView)))
			.filter((rings) => rings[0] && clipToLimits(rings[0], limits).length >= 3),
	})).filter((warning) => warning.polygons.length > 0);
};

// label and color for each type of warning provided, most significant first
const keyFor = (warnings) => {
	const events = [...new Set(warnings.map((warning) => warning.event))];
	const known = WARNING_TYPES.filter((type) => events.includes(type.event));
	const other = events
		.filter((event) => !WARNING_TYPES.some((type) => type.event === event))
		.sort()
		.map((event, index) => ({
			event,
			label: event.replace(/\s+Warning$/i, ''),
			color: OTHER_COLORS[index % OTHER_COLORS.length],
		}));
	return [...known, ...other];
};

// a solid outline with a light fill of the same color for each warning
const drawWarnings = (warnings, key, size) => {
	const [canvas, context] = createCanvas(size);
	context.lineJoin = 'round';

	// the most significant is drawn last so it ends up on top
	const rank = (warning) => key.findIndex((type) => type.event === warning.event);
	[...warnings].sort((a, b) => rank(b) - rank(a)).forEach((warning) => {
		const { color } = key[rank(warning)];
		const path = new Path2D();
		warning.polygons.flat().forEach((ring) => {
			ring.forEach((point, index) => {
				if (index === 0) {
					path.moveTo(point[PX], point[PY]);
				} else {
					path.lineTo(point[PX], point[PY]);
				}
			});
			path.closePath();
		});

		context.globalAlpha = FILL_OPACITY;
		context.fillStyle = color;
		context.fill(path, 'evenodd');
		context.globalAlpha = 1;

		// the same shadow as the text (see text-shadow in shared/_utils.scss): a black copy of the
		// line offset down and to the right, and a black edge all the way around it
		context.strokeStyle = 'black';
		context.lineWidth = OUTLINE_WIDTH;
		context.translate(SHADOW_OFFSET, SHADOW_OFFSET);
		context.stroke(path);
		context.translate(-SHADOW_OFFSET, -SHADOW_OFFSET);
		context.lineWidth = OUTLINE_WIDTH + (SHADOW_OUTLINE * 2);
		context.stroke(path);
		context.strokeStyle = color;
		context.lineWidth = OUTLINE_WIDTH;
		context.stroke(path);
	});

	return canvas;
};

class ActiveWarnings extends WeatherDisplay {
	constructor(navId, elemId) {
		super(navId, elemId, 'Active Warnings', true);

		// the map fills the area where the current conditions scroll, and there is no clock in the header
		this.okToDrawCurrentConditions = false;
		this.okToDrawCurrentDateTime = false;
		// don't display on progress/navigation screen
		this.showOnProgress = false;

		// warnings change quickly, use the same 1-minute refresh as hazards
		this.refreshTime = 60_000;

		// 0 screens skips this during "play" until a warning is found
		this.timing.totalScreens = 0;

		// play does not start until this has loaded, so a warning map can be shown first
		this.holdsStart = true;
	}

	async getData(weatherParameters, refresh) {
		// a new location has nothing to show until its warnings are loaded
		if (!refresh) {
			this.setScreens(0);
			this.clearRadar();
		}
		if (!super.getData(weatherParameters, refresh)) return;

		// the base map does not cover alaska and hawaii
		if (this.weatherParameters.state === 'AK' || this.weatherParameters.state === 'HI') {
			this.setScreens(0);
			this.setStatus(STATUS.noData);
			return;
		}

		try {
			const view = calcView(this.weatherParameters);
			// warnings are selected by the standard view in every display mode
			const standard = calcView(this.weatherParameters, RADAR_STANDARD_SIZE);
			const states = await statesInView(standard, this.weatherParameters.state);
			const warnings = await getWarnings(states, () => this.stillWaiting());
			// turned off while the request was running
			if (!this.isEnabled) return;

			// no fall back to a previous fetch, a warning that can not be confirmed is not shown
			if (!warnings) {
				if (debugFlag('verbose-failures')) {
					console.warn(`Active Warnings request failed for ${states.join(',')}`);
				}
				this.setScreens(0);
				this.setStatus(STATUS.failed);
				return;
			}

			this.data = warnings;
			await this.buildMap(view, standard);
		} catch (error) {
			console.error(`Unexpected Active Warnings error: ${error.message}`);
			this.setScreens(0);
			if (this.isEnabled) this.setStatus(STATUS.failed);
		}
	}

	// all of the rendering happens here so that drawCanvas() has nothing to do but show the result
	async buildMap(view, standard) {
		this.view = view;
		const warnings = warningsInView(this.data, view, standard);

		if (debugFlag(this.elemId)) {
			console.log(`ActiveWarnings: ${warnings.length} of ${this.data.length} warning polygons are on the map [${warnings.map((warning) => warning.event).join(', ')}]`);
		}

		// nothing on the map, skip the display
		if (warnings.length === 0) {
			this.setScreens(0);
			this.setStatus(STATUS.noData);
			return;
		}

		const key = keyFor(warnings);
		const polygons = drawWarnings(warnings, key, view.radarFinalSize);

		// base map and overlay tiles, with the radar between them and the warnings on top
		setTiles({
			user: view.user,
			elemId: this.elemId,
		});
		// a radar image for this view stays in place until a newer one arrives, one drawn for
		// another view would be out of place
		if (this.radarViewKey !== viewKeyOf(view)) this.clearRadar();
		this.elem.querySelector('.polygon-layer').replaceChildren(polygons);

		// color key for the warnings on the map only
		const legend = document.createElement('div');
		legend.classList.add('legend');
		legend.append(...key.slice(0, KEY_MAX).map((type) => {
			const line = document.createElement('div');
			line.textContent = type.label;
			line.style.color = type.color;
			return line;
		}));
		this.elem.querySelector('.header .right').replaceChildren(legend);

		this.setScreens(1);
		this.setStatus(STATUS.loaded);

		// the map is ready without the radar, which is added when it arrives. this is not awaited so
		// the start of play is not held up by the radar images
		this.updateRadar(view);
	}

	// put the most recent radar image for the view in the radar layer
	async updateRadar(view) {
		const request = Symbol('radar');
		this.radarRequest = request;
		const canvas = await this.getRadar(view);

		// a newer map was built, or the display was reset or turned off, while the image loaded
		if (this.radarRequest !== request || !canvas || !this.isEnabled) return;

		const layer = this.elem.querySelector('.radar-layer');
		if (layer.firstChild === canvas) return;

		// the image can arrive while the map is on screen, let ws4channels know the picture changed
		const onScreen = this.active;
		if (onScreen) WeatherDisplay.sendRenderStart();
		layer.replaceChildren(canvas);
		this.radarViewKey = viewKeyOf(view);
		if (onScreen) WeatherDisplay.sendRenderEnd();
	}

	// remove the radar image and drop any request for one that is still loading
	clearRadar() {
		this.radarRequest = null;
		this.radarViewKey = null;
		this.elem?.querySelector('.radar-layer')?.replaceChildren();
	}

	// the most recent radar image for the view, or null when it is not available. the map is still
	// worth showing without it
	async getRadar({ user, projection, radarFinalSize }) {
		const key = `${viewKeyOf({ user, radarFinalSize })}-${Math.floor(Date.now() / RADAR_INTERVAL)}`;
		if (this.radar?.key === key) return this.radar.canvas;

		try {
			const images = await getRecentRadars(RADAR_IMAGE_COUNT, user, projection);
			const latest = images.at(-1);
			if (!latest) return null;

			// the canvas belongs to the radar cache and may be on the radar display, so take a copy
			const [canvas, context] = createCanvas(radarFinalSize);
			context.drawImage(latest.canvas, 0, 0);
			this.radar = { key, canvas };
			return canvas;
		} catch (error) {
			if (debugFlag('verbose-failures')) {
				console.warn(`ActiveWarnings: radar image unavailable (${error.message})`);
			}
			return null;
		}
	}

	setScreens(count) {
		this.timing.totalScreens = count;
		this.calcNavTiming();
	}

	reset() {
		super.reset();
		this.setScreens(0);
		this.clearRadar();
	}

	// the map is drawn for one view size. the warnings on it are the same in every mode, but they have to
	// be drawn again to fit the new view
	async modeChanged() {
		if (!this.isEnabled || !this.view) return;
		if (this.status !== STATUS.loaded && this.status !== STATUS.noData) return;

		const size = RADAR_FINAL_SIZE();
		if (size.width === this.view.radarFinalSize.width && size.height === this.view.radarFinalSize.height) return;

		// what is on the page was drawn for the previous view, remove it rather than show it out of place
		this.clearRadar();
		this.elem.querySelector('.polygon-layer').replaceChildren();
		setTiles({
			user: calcView(this.weatherParameters).user,
			elemId: this.elemId,
		});

		await this.getData(this.weatherParameters, true);
		if (this.active) this.drawCanvas();
	}

	drawCanvas() {
		super.drawCanvas();
		this.finishDraw();
	}
}

// register display, immediately after hazards
registerDisplay(new ActiveWarnings(1, 'active-warnings'));
