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

// code that's only included for cameras that give surfaces, or rays
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.hasCameraSurface );
export const ifCameraRay = ifContext( ( { bvhData } ) => ! bvhData.hasCameraSurface );

// the "getCameraRay" of a camera that gives surfaces, returning the ray that hit the surface
export const getCameraSurfaceRayFn = wgslTagFn/* wgsl */`
	fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

		var surface: ${ cameraSurfaceStruct };
		let hasSurface = ${ contextProxyFn( 'bvhData.fns.getCameraSurface' ) }( pixel, resolution, &surface );
		ray.origin = surface.position;
		ray.direction = - surface.view;
		return hasSurface;

	}
`;
