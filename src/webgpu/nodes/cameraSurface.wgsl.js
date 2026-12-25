import { StructTypeNode } from 'three/webgpu';
import { ifContext } from './features.js';

// The first surface a path hits, from a camera with a "surfaceFn". Fields that aren't set are zero.
export const cameraSurfaceStruct = new StructTypeNode( {
	normal: 'vec3f',
	faceNormal: 'vec3f',
	color: 'vec3f',
	emission: 'vec3f',
	roughness: 'float',
	metalness: 'float',
	specularIntensity: 'float',
}, 'CameraSurface' );

// code that's only included when the camera gives the first surface
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.hasCameraSurface );
