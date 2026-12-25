import { UVMapCamera } from './UVMapCamera.js';

/**
 * Camera for baking lightmaps. Each path starts on the texel's surface as a white diffuse, so it gathers the light arriving
 * there, its irradiance, including from the lights it samples. The meshes' own colors and emission aren't in the map.
 */
export class LightmapCamera extends UVMapCamera {

	getCameraRayFn() {

		return {
			...super.getCameraRayFn(),
			fn: this.getTexelSurface,
			isSurface: true,
		};

	}

}
