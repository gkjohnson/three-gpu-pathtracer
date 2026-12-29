import { PI } from 'three/tsl';
import { contextProxy, contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';
import { UVMapCamera } from './UVMapCamera.js';

/**
 * Camera for baking lightmaps. Each texel stores the light arriving at its surface. The surface's own color and emission
 * aren't included.
 */
export class LightmapCamera extends UVMapCamera {

	getCameraRayFn() {

		const surfaceRecordStruct = contextProxy( 'shadingModel.structs.surfaceRecord' );
		const initSurfaceRecordFn = contextProxyFn( 'shadingModel.fns.initSurfaceRecord' );

		return {
			...super.getCameraRayFn(),
			surfaceFn: wgslTagFn/* wgsl */`
				fn getTexelSurface(
					pixel: vec2u,
					sample: vec2f,
					resolution: vec2f,
					ray: ptr<function, ${ rayStruct }>,
					hit: ptr<function, ${ hitRecordStruct }>,
					surface: ptr<function, ${ surfaceRecordStruct }>
				) -> bool {

					var position: vec3f;
					var normal: vec3f;
					var faceNormal: vec3f;
					if ( ! ${ this.getTexelPoint }( pixel, resolution, &position, &normal, &faceNormal ) ) {

						return false;

					}

					// a white surface seen from above. The color cancels the divide by PI in diffuse shading
					ray.origin = position;
					ray.direction = - normal;
					hit.normal = faceNormal;
					*surface = ${ initSurfaceRecordFn }( normal, faceNormal );
					surface.color = vec3f( ${ PI } );
					return true;

				}
			`,
		};

	}

}
