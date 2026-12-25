import { rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { offsetRayOriginFunc } from '../nodes/utils.wgsl.js';
import { UVMapCamera, texelSurfaceStruct } from './UVMapCamera.js';

/**
 * Camera for baking lightmaps with `LightmapShadingModel`. Each ray lands on the texel's surface, so the
 * tracer shades the texel as the first hit with light sampling. The meshes have to be in the path traced scene.
 */
export class LightmapCamera extends UVMapCamera {

	getCameraRayFn() {

		return {
			...super.getCameraRayFn(),
			fn: wgslTagFn/* wgsl */`
				fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

					var texel: ${ texelSurfaceStruct };
					if ( ! ${ this.getTexelSurface }( pixel, sample, resolution, &texel ) ) {

						return false;

					}

					// start just above the surface, by a distance that grows with the position's float precision, and aim
					// straight back down at it
					let offsetPoint = ${ offsetRayOriginFunc }( texel.position, texel.faceNormal, texel.faceNormal );
					let offset = distance( offsetPoint, texel.position );
					ray.origin = texel.position + texel.faceNormal * offset;
					ray.direction = - texel.faceNormal;
					ray.maxDist = 2.0 * offset;
					return true;

				}
			`,
		};

	}

}
