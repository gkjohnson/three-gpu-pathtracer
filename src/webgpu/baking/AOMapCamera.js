import { contextProxy, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rand2, RNG_INDEX_APERTURE_SAMPLE } from '../nodes/random.wgsl.js';
import { sampleHemisphereFn } from '../nodes/sampling.wgsl.js';
import { offsetRayOriginFunc } from '../nodes/utils.wgsl.js';
import { UVMapCamera } from './UVMapCamera.js';

/**
 * Camera for baking AO maps with `AOMapShadingModel`. Rays leave each texel's surface in random directions, so what they hit
 * is what occludes it.
 */
export class AOMapCamera extends UVMapCamera {

	getCameraRayFn() {

		return {
			...super.getCameraRayFn(),
			fn: wgslTagFn/* wgsl */`
				fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

					var position: vec3f;
					var normal: vec3f;
					var faceNormal: vec3f;
					if ( ! ${ this.getTexelPoint }( pixel, resolution, &position, &normal, &faceNormal ) ) {

						return false;

					}

					// pick a direction around the shading normal, and flip it if it goes below the triangle
					var direction = ${ sampleHemisphereFn }( normal, ${ rand2 }( ${ RNG_INDEX_APERTURE_SAMPLE } ) );
					let below = dot( direction, faceNormal );
					if ( below < 0.0 ) {

						direction -= 2.0 * below * faceNormal;

					}

					ray.direction = direction;
					ray.origin = ${ offsetRayOriginFunc }( position, direction, faceNormal );

					// surfaces past the radius don't occlude
					ray.maxDist = ${ contextProxy( 'shadingModel.radius' ) };
					return true;

				}
			`,
		};

	}

}
