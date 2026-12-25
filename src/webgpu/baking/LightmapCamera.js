import { rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { cameraSurfaceStruct } from '../nodes/cameraSurface.wgsl.js';
import { UVMapCamera, texelSurfaceStruct } from './UVMapCamera.js';

/**
 * Camera for baking lightmaps. Each texel stores the light arriving at its surface. The surface's own color and emission
 * aren't included.
 */
export class LightmapCamera extends UVMapCamera {

	getCameraRayFn() {

		return {
			...super.getCameraRayFn(),

			// texels without a surface are skipped
			fn: wgslTagFn/* wgsl */`
				fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

					return false;

				}
			`,

			// A matte surface. The color is PI because a white surface reflects its light divided by PI.
			surfaceFn: wgslTagFn/* wgsl */`
				fn getCameraSurface( pixel: vec2u, resolution: vec2f, surface: ptr<function, ${ cameraSurfaceStruct }> ) -> bool {

					var texel: ${ texelSurfaceStruct };
					let hasSurface = ${ this.getTexelSurface }( pixel, vec2f( 0.5 ), resolution, &texel );
					surface.position = texel.position;
					surface.view = texel.normal;
					surface.normal = texel.normal;
					surface.faceNormal = texel.faceNormal;
					surface.color = vec3f( ${ Math.PI } );
					return hasSurface;

				}
			`,
		};

	}

}
