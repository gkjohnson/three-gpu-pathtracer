import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifContext } from './features.js';
import { sampleHemisphereFn } from './sampling.wgsl.js';
import { scatterRecordStruct } from './structs.wgsl.js';

// kernel code that's only compiled in when the camera starts its paths on surfaces. See "WebGPUPathTracer.setCamera"
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.cameraStartsOnSurface );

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
