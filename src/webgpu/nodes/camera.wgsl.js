import { contextProxy, contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifCameraSurface, ifNotCameraSurface } from './features.js';
import { hitRecordStruct } from './structs.wgsl.js';

const surfaceRecordStruct = /* @__PURE__ */ contextProxy( 'shadingModel.structs.surfaceRecord' );
const getCameraRayFn = /* @__PURE__ */ contextProxyFn( 'camera.getCameraRay' );
const getCameraSurfaceFn = /* @__PURE__ */ contextProxyFn( 'camera.getCameraSurface' );

// Starts a path at a pixel, or returns false to skip it. "hit" and "surface" are only set when the camera gives the first
// surface, with the ray starting on it and pointing at it from where it's seen.
export const startCameraPathFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn startCameraPath(
		pixel: vec2u,
		sample: vec2f,
		resolution: vec2f,
		ray: ptr<function, ${ rayStruct }>,
		hit: ptr<function, ${ hitRecordStruct }>,
		surface: ptr<function, ${ surfaceRecordStruct }>
	) -> bool {

		${ ifNotCameraSurface/* wgsl */`
			return ${ getCameraRayFn }( pixel, sample, resolution, ray );
		` }

		${ ifCameraSurface/* wgsl */`
			return ${ getCameraSurfaceFn }( pixel, sample, resolution, ray, hit, surface );
		` }

	}

`;
