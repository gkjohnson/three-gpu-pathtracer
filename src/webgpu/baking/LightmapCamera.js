import { UVMapCamera } from './UVMapCamera.js';

/**
 * Camera for baking lightmaps. Each texel stores the light arriving at its surface. The surface's own color and emission
 * aren't included.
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
