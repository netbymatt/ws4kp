// current weather conditions display
import STATUS from './status.mjs';
import preloadImg from './utils/preload-image.mjs';
import { safeJson } from './utils/fetch.mjs';
import { directionToNSEW } from './utils/calc.mjs';
import { locationCleanup, shortConditions } from './utils/string.mjs';
import largeIcon from './icons/large.mjs';
import WeatherDisplay from './weatherdisplay.mjs';
import { registerDisplay } from './navigation.mjs';
import { timeZone } from './location.mjs';
import augmentObservationWithMetar from './utils/metar.mjs';
import {
	temperature, windSpeed, pressure, distanceMeters, distanceKilometers,
} from './utils/units.mjs';
import { debugFlag } from './utils/debug.mjs';
import { isDataStale, enhanceObservationWithMapClick } from './utils/mapclick.mjs';
import { DateTime } from '../vendor/auto/luxon.mjs';
import settings from './settings.mjs';
import setHeadend from './headend.mjs';
import { StationInfo } from './utils/data-loader.mjs';
import isObsFresh from './utils/is-obs-fresh.mjs';

// barometric pressure trend, compares the latest reading with the one closest to an hour older
const PRESSURE_TREND_TARGET = 60; // minutes
const PRESSURE_TREND_MIN = 45; // minutes
const PRESSURE_TREND_MAX = 90; // minutes
// pascals per hour, most stations report in steps of 0.01 inHg (34 Pa) so this needs a change of two steps in an hour
const PRESSURE_TREND_THRESHOLD = 60;
// drawn in the Star4000 fonts to match the text
const ARROW_UP = '\u2191';
const ARROW_DOWN = '\u2193';

class CurrentWeather extends WeatherDisplay {
	constructor(navId, elemId) {
		super(navId, elemId, 'Current Conditions', true);
	}

	async getData(weatherParameters, refresh) {
		// always load the data for use in the lower scroll
		const superResult = super.getData(weatherParameters, refresh);
		// the auto refresh interval runs from the start of each fetch
		const fetchedAt = DateTime.now();
		// note: current weather does not use old data on a silent refresh
		// this is deliberate because it can pull data from more than one station in sequence

		// get the available stations
		const { stations } = this.weatherParameters;

		// Load the observations
		let observations;
		let station;
		let filledFromMetar = [];
		let usedMapClick = false;

		const metarFields = [
			{ name: 'temperature', check: (orig, metar) => orig.temperature?.value === null && metar.temperature?.value !== null },
			{ name: 'windSpeed', check: (orig, metar) => orig.windSpeed?.value === null && metar.windSpeed?.value !== null },
			{ name: 'windDirection', check: (orig, metar) => orig.windDirection?.value === null && metar.windDirection?.value !== null },
			{ name: 'windGust', check: (orig, metar) => orig.windGust?.value === null && metar.windGust?.value !== null },
			{ name: 'dewpoint', check: (orig, metar) => orig.dewpoint?.value === null && metar.dewpoint?.value !== null },
			{ name: 'barometricPressure', check: (orig, metar) => orig.barometricPressure?.value === null && metar.barometricPressure?.value !== null },
			{ name: 'relativeHumidity', check: (orig, metar) => orig.relativeHumidity?.value === null && metar.relativeHumidity?.value !== null },
			{ name: 'visibility', check: (orig, metar) => orig.visibility?.value === null && metar.visibility?.value !== null },
			{ name: 'ceiling', check: (orig, metar) => orig.cloudLayers?.[0]?.base?.value === null && metar.cloudLayers?.[0]?.base?.value !== null },
		];

		// test data quality - check required fields and allow one optional field to be missing
		const requiredFields = [
			{ name: 'temperature', check: (props) => props.temperature?.value === null, required: true },
			{ name: 'textDescription', check: (props) => props.textDescription === null || props.textDescription === '', required: true },
			{ name: 'windSpeed', check: (props) => props.windSpeed?.value === null, required: false },
			{ name: 'dewpoint', check: (props) => props.dewpoint?.value === null, required: false },
			{ name: 'barometricPressure', check: (props) => props.barometricPressure?.value === null, required: false },
			{ name: 'visibility', check: (props) => props.visibility?.value === null, required: false },
			{ name: 'relativeHumidity', check: (props) => props.relativeHumidity?.value === null, required: false },
			{ name: 'ceiling', check: (props) => props.cloudLayers?.[0]?.base?.value === null, required: false },
		];

		// station number counter
		let stationNum = 0;
		while (!observations && stationNum < stations.length) {
			// get the station
			station = stations[stationNum];
			const stationId = station.properties.stationIdentifier;

			stationNum += 1;

			let candidateObservation;
			try {
				// eslint-disable-next-line no-await-in-loop
				candidateObservation = await safeJson(`${station.id}/observations`, {
					data: {
						limit: 15, // some stations produce data at 5 minute intervals but only full data every hour, 15 observations gives us ~75 minutes of data to backfill from if needed
					},
					retryCount: 3,
					stillWaiting: () => this.stillWaiting(),
				});
			} catch (error) {
				console.error(`Unexpected error getting Current Conditions for station ${stationId}: ${error.message} (trying next station)`);
				candidateObservation = undefined;
			}

			// Check if request was successful and has data
			if (candidateObservation && candidateObservation.features?.length > 0) {
				// Attempt making observation data usable with METAR data
				const originalData = { ...candidateObservation.features[0].properties };
				candidateObservation.features[0].properties = augmentObservationWithMetar(candidateObservation.features[0].properties);
				const augmentedData = candidateObservation.features[0].properties;
				const metarReplacements = metarFields.filter((field) => field.check(originalData, augmentedData)).map((field) => field.name);
				if (debugFlag('currentweather') && metarReplacements.length > 0) {
					console.log(`Current Conditions for station ${stationId} were augmented with METAR data for ${metarReplacements.join(', ')}`);
				}

				// Use enhanced observation with MapClick fallback
				// eslint-disable-next-line no-await-in-loop
				const enhancedResult = await enhanceObservationWithMapClick(augmentedData, {
					requiredFields,
					maxOptionalMissing: 1, // Allow one optional field to be missing
					stationId,
					stillWaiting: () => this.stillWaiting(),
					debugContext: 'currentweather',
				});

				// copy enhanced data, the timestamp is the newer of the api and mapclick
				candidateObservation.features[0].properties = enhancedResult.data;

				const { missingRequired, missingOptional } = enhancedResult;
				const missingOptionalCount = missingOptional.length;

				// Check final data age, this is after the MapClick fallback because it may have provided a newer observation
				const isFresh = isObsFresh(enhancedResult.data.timestamp);

				// Check final data quality
				// Allow one optional field to be missing
				if (isFresh && missingRequired.length === 0 && missingOptionalCount <= 1) {
					// Station data is good, use it
					observations = candidateObservation;
					filledFromMetar = metarReplacements;
					usedMapClick = enhancedResult.wasImproved;

					// icon may not be supplied on every observation from 5-minute update stations
					// pull the icon from up to an hour ago
					observations.features[0].properties.icon = candidateObservation.features.find((observation) => observation.properties.icon)?.properties?.icon ?? null;

					if (debugFlag('currentweather') && missingOptional.length > 0) {
						console.log(`Data for station ${stationId} is missing optional fields: ${missingOptional.join(', ')} (acceptable)`);
					}
				} else if (!isFresh) {
					if (debugFlag('currentweather')) {
						console.log(`Data for station ${stationId} is too old: ${enhancedResult.data.timestamp} (trying next station)`);
					}
				} else {
					const allMissing = [...missingRequired, ...missingOptional];
					if (debugFlag('currentweather')) {
						console.log(`Data for station ${stationId} is missing fields: ${allMissing.join(', ')} (${missingRequired.length} required, ${missingOptionalCount} optional) (trying next station)`);
					}
				}
			} else if (debugFlag('verbose-failures')) {
				if (!candidateObservation) {
					console.log(`Current Conditions for station ${stationId} failed, trying next station`);
				} else {
					console.log(`No features returned for station ${stationId}, trying next station`);
				}
			}
		}
		// test for data received
		if (!observations) {
			console.error('Current Conditions failure: all nearby weather stations exhausted!');
			if (this.isEnabled) this.setStatus(STATUS.noData);
			setHeadend('station', 'none available');
			setHeadend('observed');
			// release anyone waiting, they get the data from the last successful load (undefined if there isn't any)
			this.getDataCallback();
			return;
		}

		// we only get here if there was no error above
		this.data = parseData({ ...observations, station, usedMapClick });
		this.getDataCallback();

		// Check final data age
		const { isStale, ageInMinutes } = isDataStale(observations.features[0].properties.timestamp, 80); // hourly observation + 20 minute propagation delay
		this.isStaleData = isStale;

		if (isStale && debugFlag('currentweather')) {
			console.warn(`Current Conditions: Data is ${ageInMinutes.toFixed(0)} minutes old (from ${new Date(observations.features[0].properties.timestamp).toISOString()})`);
		}

		// headend is updated even when disabled because the data still feeds the lower scroll
		updateHeadend(station, observations, fetchedAt, filledFromMetar, isStale, ageInMinutes);

		// stop here if we're disabled
		if (!superResult) return;

		// Data is available, ensure we're enabled for display
		this.timing.totalScreens = 1;

		// preload the icon if available
		if (observations.features[0].properties.icon) {
			const iconResult = largeIcon(observations.features[0].properties.icon);
			if (iconResult) {
				preloadImg(iconResult);
			}
		}
		this.setStatus(STATUS.loaded);
	}

	async drawCanvas() {
		super.drawCanvas();

		// Update header text based on data staleness
		const headerTop = this.elem.querySelector('.header .title .top');
		if (headerTop) {
			headerTop.textContent = this.isStaleData ? 'Recent' : 'Current';
		}

		let condition = this.data.observations.textDescription;
		if (condition.length > 15) {
			condition = shortConditions(condition);
		}

		const wind = (typeof this.data.WindSpeed === 'number') ? this.data.WindDirection.padEnd(3, ' ') + this.data.WindSpeed.toString().padStart(2, ' ') : this.data.WindSpeed;

		// get location (city name) from StationInfo if available (allows for overrides)
		// longer name allowed if in wide-enhanced
		const locationLimit = (settings.wide?.value && settings.enhanced?.value) ? 25 : 20;
		const location = ((await StationInfo)[this.data.station.properties.stationIdentifier]?.city ?? locationCleanup(this.data.station.properties.name)).substring(0, locationLimit);

		const fill = {
			temp: this.data.Temperature + String.fromCharCode(176),
			condition,
			wind,
			'wind-portrait': wind,
			'wind-gust-portrait': this.data.WindGust,
			location,
			'portrait-location': location,
			humidity: `${this.data.Humidity}%`,
			dewpoint: this.data.DewPoint + String.fromCharCode(176),
			ceiling: (this.data.Ceiling === 0 ? 'Unlimited' : this.data.Ceiling + this.data.CeilingUnit),
			visibility: this.data.Visibility + this.data.VisibilityUnit,
			pressure: `${this.data.Pressure} ${this.data.PressureDirection}`,
			icon: { type: 'img', src: this.data.Icon },
		};

		if (this.data.WindGust !== '-') {
			fill['wind-gusts'] = `Gusts to ${this.data.WindGust}`;
		}

		if (this.data.observations.heatIndex.value && this.data.HeatIndex !== this.data.Temperature) {
			fill['heat-index-label'] = 'Heat Index:';
			fill['heat-index'] = this.data.HeatIndex + String.fromCharCode(176);
		} else if (this.data.observations.windChill.value && this.data.WindChill !== '' && this.data.WindChill < this.data.Temperature) {
			fill['heat-index-label'] = 'Wind Chill:';
			fill['heat-index'] = this.data.WindChill + String.fromCharCode(176);
		}

		const area = this.elem.querySelector('.main');

		area.innerHTML = '';
		const filledTemplate = this.fillTemplate('weather', fill);

		// adjust visibility of wind gust/portrait
		if (this.data.WindGust !== '-') {
			filledTemplate.querySelector('.row:has(.wind-gust-portrait)').classList.remove('hidden');
		}
		if (!Number.isNaN(Number(this.data.Pressure))) {
			filledTemplate.querySelector('.row.pressure-row').classList.remove('hidden');
		}

		area.append(filledTemplate);

		this.finishDraw();
	}

	// make data available outside this class
	// always resolves to { data, parameters }, data is undefined if loading failed
	async getCurrentWeather(stillWaiting) {
		// an external caller has requested data, set up auto reload
		this.setAutoReload();
		const data = await this.dataReady(stillWaiting);
		return { data, parameters: this.weatherParameters };
	}
}

// format the received data
const parseData = (data) => {
	// get the unit converter
	const windConverter = windSpeed();
	const temperatureConverter = temperature();
	const metersConverter = distanceMeters();
	const kilometersConverter = distanceKilometers();
	const pressureConverter = pressure();

	const observations = backfill(data.features);
	// values from api are provided in metric
	data.observations = observations;
	data.Temperature = temperatureConverter(observations.temperature.value);
	data.TemperatureUnit = temperatureConverter.units;
	data.DewPoint = temperatureConverter(observations.dewpoint.value);
	data.Ceiling = metersConverter(observations.cloudLayers[0]?.base?.value ?? 0);
	data.CeilingUnit = metersConverter.units;
	data.Visibility = kilometersConverter(observations.visibility.value);
	data.VisibilityUnit = kilometersConverter.units;
	data.Pressure = pressureConverter(observations.barometricPressure.value);
	data.PressureUnit = pressureConverter.units;
	data.HeatIndex = temperatureConverter(observations.heatIndex.value);
	data.WindChill = temperatureConverter(observations.windChill.value);
	data.WindSpeed = windConverter(observations.windSpeed.value);
	data.WindDirection = directionToNSEW(observations.windDirection.value);
	data.WindGust = windConverter(observations.windGust.value);
	data.WindUnit = windConverter.units;
	data.Humidity = Math.round(observations.relativeHumidity.value);

	// Get the large icon, but provide a fallback if it returns false
	const iconResult = largeIcon(observations.icon);
	data.Icon = iconResult || observations.icon; // Use original icon if getLargeIcon returns false

	// MapClick pressure may not be comparable to the api's older readings, so no trend is shown when it was used
	data.PressureDirection = data.usedMapClick ? '' : pressureTrend(data.features);
	data.TextConditions = observations.textDescription;

	// set wind speed of 0 as calm
	if (data.WindSpeed === 0) data.WindSpeed = 'Calm';

	return data;
};

// determine the pressure trend: an up arrow (rising), a down arrow (falling) or an empty string for steady or not enough data
const pressureTrend = (features) => {
	const readings = features
		.map(({ properties }) => ({
			time: DateTime.fromISO(properties.timestamp).toMillis(),
			value: properties.barometricPressure?.value ?? null,
		}))
		.filter(({ value }) => value !== null)
		.sort((a, b) => b.time - a.time);
	if (readings.length < 2) return '';

	// find the reading closest to the target age, relative to the latest reading
	const [latest, ...older] = readings;
	const [reference] = older
		.map(({ time, value }) => ({ value, minutes: (latest.time - time) / 60_000 }))
		.filter(({ minutes }) => minutes >= PRESSURE_TREND_MIN && minutes <= PRESSURE_TREND_MAX)
		.sort((a, b) => Math.abs(a.minutes - PRESSURE_TREND_TARGET) - Math.abs(b.minutes - PRESSURE_TREND_TARGET));
	if (!reference) return '';

	const changePerHour = (latest.value - reference.value) / (reference.minutes / 60);
	if (changePerHour >= PRESSURE_TREND_THRESHOLD) return ARROW_UP;
	if (changePerHour <= -PRESSURE_TREND_THRESHOLD) return ARROW_DOWN;
	return '';
};

// default to the latest data in the provided observations, but use older data if something is missing
const backfill = (data) => {
	// make easy to use timestamps
	const sortedData = data.map((observation) => {
		observation.timestamp = DateTime.fromISO(observation.properties.timestamp);
		return observation;
	});

	// sort by timestamp with [0] being the earliest
	sortedData.sort((a, b) => b.timestamp - a.timestamp);

	// create the result data
	const result = {};

	// backfill each property
	Object.keys(sortedData[0].properties).forEach((key) => {
		// qualify the key (must have value)
		if (Object.hasOwn(sortedData[0].properties?.[key] ?? {}, 'value')) {
			// backfill this property
			result[key] = backfillProperty(sortedData, key);
		} else {
			// use the property as is
			result[key] = sortedData[0].properties[key];
		}
	});

	return result;
};

// return the property with a value closest to the [0] index
// reduce returns the first non-null value in the array
const backfillProperty = (data, key) => data.reduce(
	(prev, cur) => {
		const curValue = cur.properties?.[key]?.value;
		if (prev.value === null && curValue !== null && curValue !== undefined) return cur.properties[key];
		return prev;
	},
	{ value: null }, // null is the default provided by the api
);

// the station list is in distance order but a station is skipped when its data is incomplete
// show the one that was actually used along with when it reported and the refresh schedule
const updateHeadend = (station, observations, fetchedAt, filledFromMetar, isStale, ageInMinutes) => {
	const zone = timeZone();
	const observedAt = DateTime.fromISO(observations.features[0].properties.timestamp).setZone(zone);
	let observed = observedAt.toFormat('h:mm a');
	if (isStale) observed += ` (stale, ${ageInMinutes.toFixed(0)} min old)`;
	if (filledFromMetar.length > 0) observed += `, METAR filled ${filledFromMetar.join(', ')}`;

	const nextRefresh = fetchedAt.plus({ milliseconds: settings.refreshTime.value });

	setHeadend('station', station.properties.stationIdentifier);
	setHeadend('observed', observed);
	setHeadend('refreshed', `${fetchedAt.setZone(zone).toFormat('h:mm a')}, next ${nextRefresh.setZone(zone).toFormat('h:mm a')}`);
};

const display = new CurrentWeather(2, 'current-weather');
registerDisplay(display);

const getCurrentWeather = display.getCurrentWeather.bind(display);

export default getCurrentWeather;
