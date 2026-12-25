import { StructTypeNode } from 'three/webgpu';
import { contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifContext } from './features.js';
import { sampleHemisphereFn } from './sampling.wgsl.js';
import { scatterRecordStruct } from './structs.wgsl.js';

// a surface for a path to start on, in world space, from a camera with "isSurface" set
export const cameraSurfaceStruct = new StructTypeNode( {
	position: 'vec3f',
	normal: 'vec3f',
	faceNormal: 'vec3f',
}, 'CameraSurface' );

// code that's only included for cameras that give surfaces, or rays
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.isCameraSurface );
const ifCameraRay = ifContext( ( { bvhData } ) => ! bvhData.isCameraSurface );

const getCameraRayFn = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getCameraRay' );

// Starts a pixel's path, or returns false to skip it. For a surface the ray points straight at it, and "faceNormal" is set.
export const startCameraPathFn = wgslTagFn/* wgsl */`
	fn startCameraPath(
		pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }>, faceNormal: ptr<function, vec3f>,
	) -> bool {

		${ ifCameraSurface/* wgsl */`
			var surface: ${ cameraSurfaceStruct };
			let hasSurface = ${ getCameraRayFn }( pixel, sample, resolution, &surface );
			ray.origin = surface.position;
			ray.direction = - surface.normal;
			*faceNormal = surface.faceNormal;
			return hasSurface;
		` }

		${ ifCameraRay/* wgsl */`
			return ${ getCameraRayFn }( pixel, sample, resolution, ray );
		` }

	}
`;

// The surface is shaded as white diffuse. Light from below the triangle is ignored.
export const evalCameraSurfaceFn = wgslTagFn/* wgsl */`
	fn evalCameraSurface( normal: vec3f, faceNormal: vec3f, direction: vec3f ) -> ${ scatterRecordStruct } {

		var record: ${ scatterRecordStruct };
		let cosine = dot( normal, direction );
		if ( cosine > 0.0 && dot( faceNormal, direction ) > 0.0 ) {

			record.color = vec3f( cosine );
			record.pdf = cosine / PI;
			record.direction = direction;

		}

		return record;

	}
`;

export const sampleCameraSurfaceFn = wgslTagFn/* wgsl */`
	fn sampleCameraSurface( normal: vec3f, faceNormal: vec3f, uv: vec2f ) -> ${ scatterRecordStruct } {

		return ${ evalCameraSurfaceFn }( normal, faceNormal, ${ sampleHemisphereFn }( normal, uv ) );

	}
`;
