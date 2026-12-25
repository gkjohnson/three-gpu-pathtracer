import { StructTypeNode } from 'three/webgpu';
import { contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifContext } from './features.js';

// The first surface a path hits, from a camera with a "surfaceFn". Fields that aren't set are zero.
export const cameraSurfaceStruct = new StructTypeNode( {
	position: 'vec3f',

	// the direction toward the viewer
	view: 'vec3f',
	normal: 'vec3f',
	faceNormal: 'vec3f',

	// material
	color: 'vec3f',
	emission: 'vec3f',
	roughness: 'float',
	metalness: 'float',
	specularIntensity: 'float',
}, 'CameraSurface' );

// code that's only included when the camera has a "surfaceFn"
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.hasCameraSurface );

const getCameraRayFn = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getCameraRay' );
const getCameraSurfaceFn = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getCameraSurface' );

// Starts a pixel's path on the camera's surface if it has one, or with a ray to trace. Returns false to skip the pixel.
// For a surface the ray is the one that hit it.
export const startCameraPathFn = wgslTagFn/* wgsl */`
	fn startCameraPath(
		pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }>, isSurface: ptr<function, bool>,
	) -> bool {

		${ ifCameraSurface/* wgsl */`
			var surface: ${ cameraSurfaceStruct };
			if ( ${ getCameraSurfaceFn }( pixel, resolution, &surface ) ) {

				ray.origin = surface.position;
				ray.direction = - surface.view;
				*isSurface = true;
				return true;

			}
		` }

		return ${ getCameraRayFn }( pixel, sample, resolution, ray );

	}
`;
