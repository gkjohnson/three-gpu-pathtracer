import { rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { cameraSurfaceStruct } from '../nodes/cameraSurface.wgsl.js';
import { rand2, RNG_INDEX_APERTURE_SAMPLE } from '../nodes/random.wgsl.js';
import { sampleHemisphereFn } from '../nodes/sampling.wgsl.js';
import { offsetRayOriginFunc } from '../nodes/utils.wgsl.js';
import { UVMapCamera } from './UVMapCamera.js';

/**
 * Camera for baking AO maps with `AOMapShadingModel`. Each ray leaves the texel's surface in a cosine
 * weighted direction around its shading normal, normal map included, so the first hit is the occluder.
 */
export class AOMapCamera extends UVMapCamera {

	getCameraRayFn() {

		return {
			...super.getCameraRayFn(),
			fn: wgslTagFn/* wgsl */`
				fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

					var texel: ${ cameraSurfaceStruct };
					if ( ! ${ this.getTexelSurface }( pixel, sample, resolution, &texel ) ) {

						return false;

					}

					// sample around the shading normal, mirroring directions below the triangle back above it
					var direction = ${ sampleHemisphereFn }( texel.normal, ${ rand2 }( ${ RNG_INDEX_APERTURE_SAMPLE } ) );
					let below = dot( direction, texel.faceNormal );
					if ( below < 0.0 ) {

						direction -= 2.0 * below * texel.faceNormal;

					}

					ray.direction = direction;
					ray.origin = ${ offsetRayOriginFunc }( texel.position, direction, texel.faceNormal );
					ray.maxDist = 0.0;
					return true;

				}
			`,
		};

	}

}
