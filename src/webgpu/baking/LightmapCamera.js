import { contextProxy, contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { UVMapCamera, texelSurfaceStruct } from './UVMapCamera.js';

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

			// starts on the texel's surface, looking straight at it
			fn: wgslTagFn/* wgsl */`
				fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

					var texel: ${ texelSurfaceStruct };
					let hasSurface = ${ this.getTexelSurface }( pixel, sample, resolution, &texel );
					ray.origin = texel.position;
					ray.direction = - texel.normal;
					return hasSurface;

				}
			`,

			// A matte surface. The color is PI because a white surface reflects its light divided by PI.
			surfaceFn: wgslTagFn/* wgsl */`
				fn getCameraSurface( pixel: vec2u, resolution: vec2f, surface: ptr<function, ${ surfaceRecordStruct }> ) -> bool {

					var texel: ${ texelSurfaceStruct };
					let hasSurface = ${ this.getTexelSurface }( pixel, vec2f( 0.5 ), resolution, &texel );
					*surface = ${ initSurfaceRecordFn }( texel.normal, texel.faceNormal );
					surface.color = vec3f( ${ Math.PI } );
					return hasSurface;

				}
			`,
		};

	}

}
