import { Camera, Matrix4, Vector3 } from 'three';
import { uniform, PI } from 'three/tsl';
import { wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';

const _cameraOrigin = /* @__PURE__ */ new Vector3();

export class EquirectCamera extends Camera {

	constructor() {

		super();

		this.isEquirectCamera = true;

	}

	getCameraRayFn() {

		const cameraToWorld = uniform( new Matrix4() );
		const fn = wgslTagFn/* wgsl */`
			fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

				// screen uv to spherical direction, matching three.js' equirect orientation
				let uv = ( vec2f( pixel ) + sample ) / resolution;
				let theta = ( uv.x - 0.5 ) * 2.0 * ${ PI };
				let phi = ( 1.0 - uv.y ) * ${ PI };
				let sinPhi = sin( phi );
				let direction = vec3f( sinPhi * cos( theta ), cos( phi ), sinPhi * sin( theta ) );

				// equirect ignores the projection - orient by the camera world matrix and place the origin.
				// there is no projection far plane, so the trace distance is unbounded
				ray.origin = ( ${ cameraToWorld } * vec4f( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
				ray.direction = ( ${ cameraToWorld } * vec4f( direction, 0.0 ) ).xyz;
				ray.maxDist = 0.0;
				return true;

			}
		`;

		const update = () => {

			cameraToWorld.value.copy( this.matrixWorld );
			return false;

		};

		// every ray starts at the camera origin
		const getRayOriginBounds = ( target, boundsToWorld ) => {

			boundsToWorld.copy( this.matrixWorld );
			return target.set( _cameraOrigin.set( 0, 0, 0 ), _cameraOrigin );

		};

		return { fn, update, getRayOriginBounds };

	}

}
