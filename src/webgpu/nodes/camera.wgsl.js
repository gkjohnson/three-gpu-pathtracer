import { contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifCameraSurface, ifNotCameraSurface } from './features.js';
import { cameraSurfaceStruct } from './structs.wgsl.js';

const getCameraRayFn = /* @__PURE__ */ contextProxyFn( 'camera.getCameraRay' );
const getCameraSurfaceFn = /* @__PURE__ */ contextProxyFn( 'camera.getCameraSurface' );

// Starts a path at a pixel, or returns false to skip it. When the camera gives a surface, the ray starts on it, points against
// its normal, and "faceNormal" is set.
export const startCameraPathFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn startCameraPath( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }>, faceNormal: ptr<function, vec3f> ) -> bool {

		${ ifNotCameraSurface/* wgsl */`
			return ${ getCameraRayFn }( pixel, sample, resolution, ray );
		` }

		${ ifCameraSurface/* wgsl */`
			var surface: ${ cameraSurfaceStruct };
			let hasSurface = ${ getCameraSurfaceFn }( pixel, sample, resolution, &surface );
			ray.origin = surface.position;
			ray.direction = - surface.normal;
			*faceNormal = surface.faceNormal;
			return hasSurface;
		` }

	}

`;
