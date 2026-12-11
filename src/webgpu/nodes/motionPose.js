import { Box3, Matrix3, Matrix4, Quaternion, Vector3 } from 'three/webgpu';

const _rotationMatrix = /* @__PURE__ */ new Matrix4();
const _linear = /* @__PURE__ */ new Matrix3();
const _rotation = /* @__PURE__ */ new Matrix3();
const _inverseTranspose = /* @__PURE__ */ new Matrix3();
const _blendQuaternion = /* @__PURE__ */ new Quaternion();
const _blendPosition = /* @__PURE__ */ new Vector3();
const _blendRotation = /* @__PURE__ */ new Matrix3();
const _blendLinear = /* @__PURE__ */ new Matrix3();
const _gram = /* @__PURE__ */ new Matrix3();
const _scaleChange = /* @__PURE__ */ new Matrix3();
const _sampleBox = /* @__PURE__ */ new Box3();

// the top level bounds of a moving object hold its clusters at times over the shutter this far apart in rotation, at most
const MOTION_STEP_ANGLE = 0.1;
const MAX_MOTION_STEPS = 32;

// Splits an affine matrix into a position, a rotation and a scale matrix holding any shear, as Cycles'
// "transform_decompose", so poses blend without the shrinking of interpolated matrices. A singular matrix has no
// rotation of its own and takes "fallbackRotation", or none. Returns whether the matrix has its own rotation
function decomposePose( matrix, target, fallbackRotation = null ) {

	target.position.setFromMatrixPosition( matrix );
	_linear.setFromMatrix4( matrix );

	// singular relative to the axes' lengths, which bound the determinant, so small or thin but regular objects keep
	// their rotation
	const { quaternion } = target;
	const linearElements = _linear.elements;
	const xAxisLength = Math.hypot( linearElements[ 0 ], linearElements[ 1 ], linearElements[ 2 ] );
	const yAxisLength = Math.hypot( linearElements[ 3 ], linearElements[ 4 ], linearElements[ 5 ] );
	const zAxisLength = Math.hypot( linearElements[ 6 ], linearElements[ 7 ], linearElements[ 8 ] );
	const largestDeterminant = xAxisLength * yAxisLength * zAxisLength;
	const hasRotation = Math.abs( _linear.determinant() ) > 1e-12 * largestDeterminant;
	if ( hasRotation ) {

		// the rotation is the orthogonal polar factor, which averaging with its inverse transpose converges to. Scaling by
		// the determinant converges in a few steps even for very uneven scales (Higham)
		_rotation.copy( _linear );
		for ( let iteration = 0; iteration < 32; iteration ++ ) {

			_inverseTranspose.copy( _rotation ).invert().transpose();
			const determinantScale = 1 / Math.cbrt( Math.abs( _rotation.determinant() ) );

			let largestChange = 0;
			const rotationElements = _rotation.elements;
			for ( let i = 0; i < 9; i ++ ) {

				const averaged = 0.5 * ( determinantScale * rotationElements[ i ] + _inverseTranspose.elements[ i ] / determinantScale );
				largestChange = Math.max( largestChange, Math.abs( averaged - rotationElements[ i ] ) );
				rotationElements[ i ] = averaged;

			}

			if ( largestChange < 1e-12 ) {

				break;

			}

		}

		// a mirrored pose keeps the mirroring in its scale
		if ( _rotation.determinant() < 0 ) {

			_rotation.multiplyScalar( - 1 );

		}

		// rounded to the precision the kernels store it in, so the bounds blend the same rotation
		quaternion.setFromRotationMatrix( _rotationMatrix.setFromMatrix3( _rotation ) );
		quaternion.set( Math.fround( quaternion.x ), Math.fround( quaternion.y ), Math.fround( quaternion.z ), Math.fround( quaternion.w ) );

	} else if ( fallbackRotation !== null ) {

		quaternion.copy( fallbackRotation );

	} else {

		quaternion.identity();

	}

	// the scale is taken against the rotation as the kernels rebuild it from the stored quaternion, so the pose
	// reproduces the matrix
	_rotation.setFromMatrix4( _rotationMatrix.makeRotationFromQuaternion( quaternion ) );
	target.scale.copy( _rotation ).transpose().multiply( _linear );
	return hasRotation;

}

// Decomposes the poses an object or the camera moves between. A singular end, like a scale growing from zero, takes the
// other end's rotation so it doesn't turn. The end quaternion is stored on the start's side, so the kernels and the
// bounds blend along the same arc whatever their precision
export function decomposeMotion( startMatrix, endMatrix, start, end ) {

	const startHasRotation = decomposePose( startMatrix, start );
	const endHasRotation = decomposePose( endMatrix, end );
	if ( startHasRotation && ! endHasRotation ) {

		decomposePose( endMatrix, end, start.quaternion );

	} else if ( ! startHasRotation && endHasRotation ) {

		decomposePose( startMatrix, start, end.quaternion );

	}

	const endQuaternion = end.quaternion;
	if ( start.quaternion.dot( endQuaternion ) < 0 ) {

		endQuaternion.set( - endQuaternion.x, - endQuaternion.y, - endQuaternion.z, - endQuaternion.w );

	}

}

// Writes the world matrix at "time" between two poses into "target". This repeats the kernels' "blendPose" rather than
// using "Quaternion.slerp" so the bounds blend exactly as the kernels do
function getMotionMatrix( start, end, time, target ) {

	const startQuaternion = start.quaternion;
	const endQuaternion = end.quaternion;
	const cosAngle = startQuaternion.dot( endQuaternion );
	const isNearlyEqual = cosAngle > 0.9995;
	let startWeight, endWeight;
	if ( isNearlyEqual ) {

		// nearly equal rotations blend linearly, where slerp would divide by almost zero
		startWeight = 1 - time;
		endWeight = time;

	} else {

		const angle = Math.acos( cosAngle );
		startWeight = Math.sin( ( 1 - time ) * angle ) / Math.sin( angle );
		endWeight = Math.sin( time * angle ) / Math.sin( angle );

	}

	_blendQuaternion.set(
		startWeight * startQuaternion.x + endWeight * endQuaternion.x,
		startWeight * startQuaternion.y + endWeight * endQuaternion.y,
		startWeight * startQuaternion.z + endWeight * endQuaternion.z,
		startWeight * startQuaternion.w + endWeight * endQuaternion.w,
	);

	if ( isNearlyEqual ) {

		_blendQuaternion.normalize();

	}

	_blendRotation.setFromMatrix4( target.makeRotationFromQuaternion( _blendQuaternion ) );
	for ( let i = 0; i < 9; i ++ ) {

		_blendLinear.elements[ i ] = start.scale.elements[ i ] * ( 1 - time ) + end.scale.elements[ i ] * time;

	}

	_blendLinear.premultiply( _blendRotation );
	_blendPosition.lerpVectors( start.position, end.position, time );
	return target.setFromMatrix3( _blendLinear ).setPosition( _blendPosition );

}

// Returns the largest singular value of a 3x3 matrix: the root of the largest eigenvalue of the symmetric "m^T m",
// solved in closed form with the trigonometric method for symmetric 3x3 matrices
function getSpectralNorm( matrix ) {

	const gramElements = _gram.copy( matrix ).transpose().multiply( matrix ).elements;
	const xx = gramElements[ 0 ];
	const xy = gramElements[ 1 ];
	const xz = gramElements[ 2 ];
	const yy = gramElements[ 4 ];
	const yz = gramElements[ 5 ];
	const zz = gramElements[ 8 ];

	const mean = ( xx + yy + zz ) / 3;
	const offDiagonalSquared = xy ** 2 + xz ** 2 + yz ** 2;
	const diagonalSpreadSquared = ( xx - mean ) ** 2 + ( yy - mean ) ** 2 + ( zz - mean ) ** 2;
	const spread = Math.sqrt( ( diagonalSpreadSquared + 2 * offDiagonalSquared ) / 6 );
	if ( spread === 0 ) {

		return Math.sqrt( Math.max( mean, 0 ) );

	}

	// the eigenvalues of ( gram - mean ) / spread are 2 cos( angle ), with cos( 3 angle ) its half determinant
	const shiftedXX = ( xx - mean ) / spread;
	const shiftedYY = ( yy - mean ) / spread;
	const shiftedZZ = ( zz - mean ) / spread;
	const scaledXY = xy / spread;
	const scaledXZ = xz / spread;
	const scaledYZ = yz / spread;
	const determinant =
		shiftedXX * ( shiftedYY * shiftedZZ - scaledYZ * scaledYZ ) -
		scaledXY * ( scaledXY * shiftedZZ - scaledXZ * scaledYZ ) +
		scaledXZ * ( scaledXY * scaledYZ - scaledXZ * shiftedYY );
	const halfDeterminant = Math.min( Math.max( determinant / 2, - 1 ), 1 );
	const largestEigenvalue = mean + 2 * spread * Math.cos( Math.acos( halfDeterminant ) / 3 );
	return Math.sqrt( Math.max( largestEigenvalue, 0 ) );

}

// Returns what the top level bounds need to hold a moving object over the shutter: its world matrices at "steps" + 1
// times, whose boxes hold the chords between them, and the margin per unit distance from the origin for how far the
// arcs bulge from those chords. The bulge is at most 1 / ( 8 steps^2 ) times the most of ( R S p )'' = R'' S p + 2 R' S' p
export function getMotionBounds( start, end ) {

	// the rotation's angular speed and acceleration bounds: slerp turns evenly, and the linear blend the kernels use for
	// nearly equal rotations at most 4 tan( halfAngle / 2 ) and 16 tan^3( halfAngle / 2 )
	const cosHalfAngle = Math.min( Math.abs( start.quaternion.dot( end.quaternion ) ), 1 );
	const halfAngle = Math.acos( cosHalfAngle );
	let angularSpeed = 2 * halfAngle;
	let angularAcceleration = 0;
	if ( cosHalfAngle > 0.999 ) {

		const quarterAngleTangent = Math.tan( halfAngle / 2 );
		angularSpeed = 4 * quarterAngleTangent;
		angularAcceleration = 16 * quarterAngleTangent ** 3;

	}

	const steps = Math.min( Math.max( Math.ceil( 2 * halfAngle / MOTION_STEP_ANGLE ), 1 ), MAX_MOTION_STEPS );
	const matrices = [];
	for ( let i = 0; i <= steps; i ++ ) {

		matrices.push( getMotionMatrix( start, end, i / steps, new Matrix4() ) );

	}

	// the scale blends linearly, so its norm is at most the larger end's
	const largestScale = Math.max( getSpectralNorm( start.scale ), getSpectralNorm( end.scale ) );
	for ( let i = 0; i < 9; i ++ ) {

		_scaleChange.elements[ i ] = end.scale.elements[ i ] - start.scale.elements[ i ];

	}

	const rotationBulge = ( angularSpeed * angularSpeed + angularAcceleration ) * largestScale;
	const rotationAndScaleBulge = 2 * angularSpeed * getSpectralNorm( _scaleChange );
	const margin = ( rotationBulge + rotationAndScaleBulge ) / ( 8 * steps * steps );
	return { matrices, margin };

}

// Grows "target" to hold "localBox" over the shutter: the box at each sampled time, plus the margin for the arcs between
// them at its farthest corner from the origin
export function expandByMotion( localBox, { matrices, margin }, target ) {

	for ( let i = 0, l = matrices.length; i < l; i ++ ) {

		target.union( _sampleBox.copy( localBox ).applyMatrix4( matrices[ i ] ) );

	}

	const { min, max } = localBox;
	const farthestX = Math.max( Math.abs( min.x ), Math.abs( max.x ) );
	const farthestY = Math.max( Math.abs( min.y ), Math.abs( max.y ) );
	const farthestZ = Math.max( Math.abs( min.z ), Math.abs( max.z ) );
	const farthestCornerDistance = Math.hypot( farthestX, farthestY, farthestZ );
	return target.expandByScalar( margin * farthestCornerDistance );

}
