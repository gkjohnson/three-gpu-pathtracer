import { StructTypeNode } from 'three/webgpu';
import { contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifContext } from './features.js';
import { sampleHemisphereFn } from './sampling.wgsl.js';
import { scatterRecordStruct } from './structs.wgsl.js';

// the surface a camera's "fn" gives when it has "isSurface" set, in world space. See "WebGPUPathTracer.setCamera"
export const cameraSurfaceStruct = new StructTypeNode( {
	position: 'vec3f',
	normal: 'vec3f',
	faceNormal: 'vec3f',
}, 'CameraSurface' );

// kernel code that's only compiled in when the camera gives surfaces to start its paths on, or rays
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.isCameraSurface );
const ifCameraRay = ifContext( ( { bvhData } ) => ! bvhData.isCameraSurface );

// Starts a pixel's path with the camera's ray, or on its surface as if a ray had arrived there straight into the shading
// normal, which also sets the face normal. Returns false if the camera skips the pixel
const getCameraRayFn = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getCameraRay' );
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

// The surface a path starts on is a white diffuse, so the path gathers its irradiance. No light arrives from below its face,
// even where the shading normal leans toward it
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
