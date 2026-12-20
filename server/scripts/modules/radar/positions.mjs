import { RADAR_FINAL_SIZE, PX, PY } from './constants.mjs';

const shiftPixelForUserGenerator = (user) => {
	const radarFinalSize = RADAR_FINAL_SIZE();
	const shiftPixelForUser = ([px, py]) => [
		px + user[PX] - (radarFinalSize.width / 2),
		py + user[PY] - (radarFinalSize.height / 2),
	];
	return shiftPixelForUser;
};

export {
	// eslint-disable-next-line import-x/prefer-default-export
	shiftPixelForUserGenerator,
};
