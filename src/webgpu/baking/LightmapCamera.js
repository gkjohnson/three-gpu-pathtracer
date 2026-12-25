import { rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { UVMapCamera, texelSurfaceStruct } from './UVMapCamera.js';

/**
 * Camera for baking lightmaps. Each path starts on the texel's surface as a white diffuse, so it gathers the light arriving
 * there, its irradiance, including from the lights it samples. The meshes' own colors and emission aren't in the map.
 */
export class LightmapCamera extends UVMapCamera {

	getCameraRayFn() {

		const { getTexelSurface } = this;

		return {
			...super.getCameraRayFn(),

			// arrives at the surface along its shading normal
			fn: wgslTagFn/* wgsl */`
				fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

					var texel: ${ texelSurfaceStruct };
					let isCovered = ${ getTexelSurface }( pixel, resolution, &texel );
					ray.origin = texel.position;
					ray.direction = - texel.normal;
					ray.maxDist = 0.0;
					return isCovered;

				}
			`,
			surfaceNormalFn: wgslTagFn/* wgsl */`
				fn getCameraSurfaceNormal( pixel: vec2u, resolution: vec2f ) -> vec3f {

					var texel: ${ texelSurfaceStruct };
					${ getTexelSurface }( pixel, resolution, &texel );
					return texel.faceNormal;

				}
			`,
		};

	}

}
