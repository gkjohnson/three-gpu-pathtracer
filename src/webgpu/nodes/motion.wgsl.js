import { float } from 'three/tsl';
import { wgslTagFn, wgslTagCode, contextProxy, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { selectFeature } from './features.js';

const objectsStorage = /* @__PURE__ */ contextProxy( 'bvhData.storage.objects' );
const getObjectRecordFn = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getObjectRecord' );

// the time over the shutter, in [ 0, 1 ), that the traversal and hit functions place the moving objects at
export const traceTime = float( 0 ).toVar( 'bvh_time' );

// Returns the matrix at "time" between two decomposed poses, for moving objects and the camera. Positions and scales
// blend linearly and rotations along the shorter arc, as in Cycles. The end quaternion is stored on the start's side,
// so this takes the arc the top level bounds hold even where its float precision would pick the other
export const blendPoseFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn blendPose(
		startPosition: vec3f, startQuaternion: vec4f, startScale: mat3x3f,
		endPosition: vec3f, endQuaternion: vec4f, endScale: mat3x3f,
		time: f32
	) -> mat4x4f {

		let cosAngle = dot( startQuaternion, endQuaternion );

		// nearly equal rotations blend linearly, where slerp would divide by almost zero
		var q: vec4f;
		if ( cosAngle > 0.9995 ) {

			q = normalize( mix( startQuaternion, endQuaternion, time ) );

		} else {

			let angle = acos( cosAngle );
			let startWeight = sin( ( 1.0 - time ) * angle ) / sin( angle );
			let endWeight = sin( time * angle ) / sin( angle );
			q = startWeight * startQuaternion + endWeight * endQuaternion;

		}

		// the quaternion's rotation matrix, as in three.js' "Matrix4.makeRotationFromQuaternion"
		let rotation = mat3x3f(
			1.0 - 2.0 * ( q.y * q.y + q.z * q.z ), 2.0 * ( q.x * q.y + q.w * q.z ), 2.0 * ( q.x * q.z - q.w * q.y ),
			2.0 * ( q.x * q.y - q.w * q.z ), 1.0 - 2.0 * ( q.x * q.x + q.z * q.z ), 2.0 * ( q.y * q.z + q.w * q.x ),
			2.0 * ( q.x * q.z + q.w * q.y ), 2.0 * ( q.y * q.z - q.w * q.x ), 1.0 - 2.0 * ( q.x * q.x + q.y * q.y ),
		);

		let scale = startScale * ( 1.0 - time ) + endScale * time;
		let linear = rotation * scale;
		let position = mix( startPosition, endPosition, time );
		return mat4x4f( vec4f( linear[ 0 ], 0.0 ), vec4f( linear[ 1 ], 0.0 ), vec4f( linear[ 2 ], 0.0 ), vec4f( position, 1.0 ) );

	}

`;

// Returns a moving object's world matrix at "time" between its start and end poses
export const getMotionMatrixFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn getMotionMatrix( objectIndex: u32, time: f32 ) -> mat4x4f {

		return ${ blendPoseFn }(
			${ objectsStorage }[ objectIndex ].startPosition, ${ objectsStorage }[ objectIndex ].startQuaternion, ${ objectsStorage }[ objectIndex ].startScale,
			${ objectsStorage }[ objectIndex ].endPosition, ${ objectsStorage }[ objectIndex ].endQuaternion, ${ objectsStorage }[ objectIndex ].endScale,
			time
		);

	}

`;

// Returns the inverse of an affine matrix, from the adjugate of its linear part
export const getAffineInverseFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn getAffineInverse( matrix: mat4x4f ) -> mat4x4f {

		let xAxis = matrix[ 0 ].xyz;
		let yAxis = matrix[ 1 ].xyz;
		let zAxis = matrix[ 2 ].xyz;
		let yzCross = cross( yAxis, zAxis );
		let determinant = dot( xAxis, yzCross );
		let adjugate = transpose( mat3x3f( yzCross, cross( zAxis, xAxis ), cross( xAxis, yAxis ) ) );
		let inverseLinear = adjugate * ( 1.0 / determinant );
		let inversePosition = - ( inverseLinear * matrix[ 3 ].xyz );
		return mat4x4f( vec4f( inverseLinear[ 0 ], 0.0 ), vec4f( inverseLinear[ 1 ], 0.0 ), vec4f( inverseLinear[ 2 ], 0.0 ), vec4f( inversePosition, 1.0 ) );

	}

`;

// Reads an object's record, with its matrices at the path's time once objects move. "index" is the WGSL expression of its index
export const getObjectRecordAt = ( index, objects = objectsStorage ) => selectFeature(
	'MOTION',
	wgslTagCode/* wgsl */`${ getObjectRecordFn }( u32( ${ index } ) )`,
	wgslTagCode/* wgsl */`${ objects }[ ${ index } ]`,
);
