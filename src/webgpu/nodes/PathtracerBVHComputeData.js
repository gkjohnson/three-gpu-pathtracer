/** @import { Object3D } from 'three/webgpu' */
import { BufferAttribute, BufferGeometry, StructTypeNode, Vector4, Mesh, SkinnedMesh, Matrix3, Matrix4, Raycaster, Triangle, Vector3, MeshBasicMaterial, DoubleSide, Box3, Quaternion } from 'three/webgpu';
import { BVHComputeData, intersectRayTriangle, bvhNodeBoundsStruct, bvhNodeStruct, rayStruct, wgslTagFn, wgslTagCode, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { float, uint, uniform } from 'three/tsl';
import { SkinnedMeshBVH, MeshBVH, SAH, NOT_INTERSECTED, INTERSECTED, STOP_TRAVERSAL, OrientedBox } from 'three-mesh-bvh';
import { getFogShadowDistanceFn } from './medium.wgsl.js';
import { ifFeature, selectFeature } from './features.js';
import { traceTime, blendPoseFn, getMotionMatrixFn, getAffineInverseFn } from './motion.wgsl.js';
import { MaterialFeatures } from '../../uniforms/MaterialsTexture.js';

const _colorVec = new Vector4();
const _instanceMatrix = /* @__PURE__ */ new Matrix4();
const _boxToMesh = /* @__PURE__ */ new Matrix4();
const _recordMatrix = /* @__PURE__ */ new Matrix4();
const _triangle = /* @__PURE__ */ new Triangle();
const _orientedBox = /* @__PURE__ */ new OrientedBox();
const _normalMatrix = /* @__PURE__ */ new Matrix3();
const _rayOrigin = /* @__PURE__ */ new Vector3();
const _rayDirection = /* @__PURE__ */ new Vector3( 0, 0, 1 );
const _startMatrix = /* @__PURE__ */ new Matrix4();
const _endMatrix = /* @__PURE__ */ new Matrix4();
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
const _cameraStart = { position: /* @__PURE__ */ new Vector3(), quaternion: /* @__PURE__ */ new Quaternion(), scale: /* @__PURE__ */ new Matrix3() };
const _cameraEnd = { position: /* @__PURE__ */ new Vector3(), quaternion: /* @__PURE__ */ new Quaternion(), scale: /* @__PURE__ */ new Matrix3() };

// the top level bounds of a moving object hold its clusters at times over the shutter this far apart in rotation, at most
const MOTION_STEP_ANGLE = 0.1;
const MAX_MOTION_STEPS = 32;

// raycasts a mesh instance from both sides
const _raycaster = /* @__PURE__ */ new Raycaster();
const _raycastTarget = {
	matrixWorld: _instanceMatrix,
	material: /* @__PURE__ */ new MeshBasicMaterial( { side: DoubleSide } ),
};

// three-mesh-bvh's object record with the material fields appended, and the words they're written at
const RECORD_VISIBLE_WORD = 32;
const RECORD_MATERIAL_INDEX_WORD = 35;
const RECORD_VISIBLE_TO_SHADOW_RAYS_WORD = 36;
const RECORD_COLOR_WORD = 40;
const objectRecordMembers = {
	matrixWorld: 'mat4x4f',
	inverseMatrixWorld: 'mat4x4f',
	visible: 'uint',
	indexOffset: 'uint',
	attributesOffset: 'uint',
	materialIndex: 'uint',
	visibleToShadowRays: 'uint',
	_alignment0: 'uint',
	_alignment1: 'uint',
	_alignment2: 'uint',
	color: 'vec4f',
};
const objectRecordStruct = new StructTypeNode( objectRecordMembers, 'PathTracerObjectRecord' );

// the record with the poses an object moves between over the shutter appended, used once objects may move. A pose is
// decomposed as in Cycles' "transform_decompose", its scale matrix holding any shear
const RECORD_START_POSITION_WORD = 44;
const RECORD_MOVING_WORD = 47;
const RECORD_START_QUATERNION_WORD = 48;
const RECORD_END_POSITION_WORD = 52;
const RECORD_END_QUATERNION_WORD = 56;
const RECORD_START_SCALE_WORD = 60;
const RECORD_END_SCALE_WORD = 72;
const motionObjectRecordStruct = new StructTypeNode( {
	...objectRecordMembers,
	startPosition: 'vec3f',
	moving: 'uint',
	startQuaternion: 'vec4f',
	endPosition: 'vec3f',
	_alignment3: 'uint',
	endQuaternion: 'vec4f',
	startScale: 'mat3x3f',
	endScale: 'mat3x3f',
}, 'PathTracerObjectRecord' );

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
function decomposeMotion( startMatrix, endMatrix, start, end ) {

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
function getMotionBounds( start, end ) {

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

// whether the object, its parents and its batched instance are visible, as three-mesh-bvh writes the record
// TODO: this copies three-mesh-bvh's private check. Restructure so the visibility is shared with three-mesh-bvh
// rather than reimplemented here
function isObjectVisible( object, instanceId ) {

	if ( object.isBatchedMesh && ! object.getVisibleAt( instanceId ) ) {

		return false;

	}

	for ( let curr = object; curr; curr = curr.parent ) {

		if ( curr.visible === false ) {

			return false;

		}

	}

	return true;

}

/**
 * Returns the geometries under the objects whose index array is used by another geometry. A BVH build reorders the
 * index in place, so these are built over a copy of it.
 *
 * @param {Array<Object3D>} objects
 * @returns {Set<BufferGeometry>}
 * @private
 */
export function getSharedIndexGeometries( objects ) {

	const indexUsers = new Map();
	objects.forEach( root => root.traverse( child => {

		const index = child.geometry?.index;
		if ( index ) {

			const geometries = indexUsers.get( index.array ) || new Set();
			geometries.add( child.geometry );
			indexUsers.set( index.array, geometries );

		}

	} ) );

	const result = new Set();
	indexUsers.forEach( geometries => {

		if ( geometries.size > 1 ) {

			geometries.forEach( geometry => result.add( geometry ) );

		}

	} );

	return result;

}

// a geometry using the source's attributes and groups with a copy of its index, so a BVH build can reorder the index
// without affecting the other geometries or meshes using it
function getIndexCopyGeometry( geometry ) {

	const result = new BufferGeometry();
	result.attributes = geometry.attributes;
	result.morphAttributes = geometry.morphAttributes;
	result.morphTargetsRelative = geometry.morphTargetsRelative;
	result.groups = geometry.groups;
	if ( geometry.index ) {

		result.index = geometry.index.clone();

	}

	return result;

}

// three-mesh-bvh's ray hit result. Shadow rays also record the share of bsdf rays the faces they skipped
// would stop, the share of light the partially transparent surfaces they passed block, and the optical
// depth of the fog volume boundaries they passed
const intersectionResultStruct = new StructTypeNode( {
	indices: 'vec4u',
	normal: 'vec3f',
	didHit: 'bool',
	barycoord: 'vec3f',
	objectIndex: 'uint',
	fogDepth: 'vec3f',
	side: 'float',
	dist: 'float',
	skippedOcclusion: 'float',
	occlusion: 'float',
}, 'PathTracerIntersectionResult' );

// a ray's nearest volume hit past "minDist"
const volumeHitStruct = new StructTypeNode( {
	didHit: 'bool',
	materialIndex: 'uint',
	dist: 'float',
	side: 'float',
	minDist: 'float',
}, 'VolumeHit' );

// Pathtracer-specific version of the BVHComputeData tht includes material mapping, property structs
export class PathtracerBVHComputeData extends BVHComputeData {

	/**
	 * @param {Object} bvh
	 * @param {Object} shadingModel
	 * @param {Object} [options]
	 * @param {Function|null} [options.getEndMatrix] - `( object, instanceId, target ) => boolean`, writes an object's world
	 *   matrix at the end of the shutter into `target`, returning false when it doesn't move. `instanceId` is -1 for meshes
	 *   that aren't instanced. The records only hold the poses objects move between when it's set.
	 */
	constructor( bvh, shadingModel, options = {} ) {

		const { getEndMatrix = null, ...rest } = options;
		super( bvh, {
			attributes: {
				position: 'vec3f',
				normal: 'oct16',
				tangent: 'oct16',
			},
			...rest,
		} );

		// the shading model owns the materials, the traversal reads them through the node context
		this.shadingModel = shadingModel;
		this.structs.objectRecord = getEndMatrix ? motionObjectRecordStruct : objectRecordStruct;
		this.bvhMap = new Map();
		this.sharedIndexGeometries = new Set();

		// the features the scene's objects add to the kernels, "MOTION" once one moves. The top level bounds of a moving
		// object's clusters hold it over the shutter
		this.getEndMatrix = getEndMatrix;
		this.adjustPrimitiveBounds = getEndMatrix ? this._adjustClusterBounds.bind( this ) : null;
		this.features = new MaterialFeatures();
		this._hasMovingObjects = false;

		// the motion of every object instance in the records being written, by object and instance index
		this._motionCache = new Map();

		// the camera's poses over the shutter, decomposed like the objects', which camera rays move between
		this.cameraMotion = {
			moving: uniform( 0, 'uint' ),
			startPosition: uniform( new Vector3() ),
			startQuaternion: uniform( new Vector4() ),
			startScale: uniform( new Matrix3() ),
			endPosition: uniform( new Vector3() ),
			endQuaternion: uniform( new Vector4() ),
			endScale: uniform( new Matrix3() ),
			inverseStartLinear: uniform( new Matrix3() ),
		};
		this._cameraMoving = false;

		// the camera's world matrices over the shutter and the margin for its arcs, as "getMotionBounds", while it moves
		this.cameraMotionBounds = null;

		// moves a ray the camera generated at its start pose to the camera's pose at "time"
		const { cameraMotion } = this;
		this.fns.moveCameraRay = wgslTagFn/* wgsl */`
			fn moveCameraRay( ray: ptr<function, ${ rayStruct }>, time: f32 ) -> void {

				if ( ${ cameraMotion.moving } != 0u ) {

					let pose = ${ blendPoseFn }(
						${ cameraMotion.startPosition }, ${ cameraMotion.startQuaternion }, ${ cameraMotion.startScale },
						${ cameraMotion.endPosition }, ${ cameraMotion.endQuaternion }, ${ cameraMotion.endScale },
						time
					);

					// into camera space by subtracting the start position first, which keeps precision far from the origin
					let cameraOrigin = ${ cameraMotion.inverseStartLinear } * ( ray.origin - ${ cameraMotion.startPosition } );
					let cameraDirection = ${ cameraMotion.inverseStartLinear } * ray.direction;
					ray.origin = ( pose * vec4f( cameraOrigin, 1.0 ) ).xyz;
					ray.direction = ( pose * vec4f( cameraDirection, 0.0 ) ).xyz;

				}

			}
		`;

	}

	/**
	 * Returns whether the box, in the space "boxToWorld" maps from, overlaps the mesh's closed volume.
	 *
	 * @param {Box3} box
	 * @param {Matrix4} boxToWorld
	 * @param {Mesh} mesh
	 * @returns {boolean}
	 */
	boxIntersectsMesh( box, boxToWorld, mesh ) {

		const instanceBVHs = this.bvh.bvhMap.get( mesh ) || [];
		for ( let instance = 0; instance < instanceBVHs.length; instance ++ ) {

			const instanceBVH = instanceBVHs[ instance ];
			if ( ! instanceBVH ) {

				continue;

			}

			_instanceMatrix.copy( mesh.matrixWorld );
			if ( mesh.isInstancedMesh || mesh.isBatchedMesh ) {

				mesh.getMatrixAt( instance, _instanceMatrix ).premultiply( mesh.matrixWorld );

			}

			_boxToMesh.copy( _instanceMatrix ).invert().multiply( boxToWorld );
			_orientedBox.set( box.min, box.max, _boxToMesh );
			_orientedBox.needsUpdate = true;

			// the volume's surface passes through the box
			const crossesSurface = instanceBVH.shapecast( {
				intersectsBounds: bounds => _orientedBox.intersectsBox( bounds ),
				intersectsTriangle: triangle => _orientedBox.intersectsTriangle( triangle ),
			} );

			if ( crossesSurface ) {

				return true;

			}

			// otherwise the box is inside if the nearest hit is a back face
			box.getCenter( _rayOrigin ).applyMatrix4( boxToWorld );
			_raycaster.set( _rayOrigin, _rayDirection );
			_raycaster.firstHitOnly = true;
			const hit = instanceBVH.raycastObject3D( _raycastTarget, _raycaster )[ 0 ];
			if ( hit ) {

				_normalMatrix.getNormalMatrix( _instanceMatrix );
				if ( hit.face.normal.applyMatrix3( _normalMatrix ).dot( _rayDirection ) > 0 ) {

					return true;

				}

			}

		}

		return false;

	}

	updateUvAttributesFromScene() {

		const { attributes } = this;
		const keys = new Set( [ 'color' ] );
		delete attributes.color;
		for ( let i = 0; i < 8; i ++ ) {

			const key = i === 0 ? 'uv' : 'uv' + i;
			delete attributes[ key ];
			keys.add( key );

		}

		this.getRootObject().traverse( c => {

			if ( c.geometry ) {

				for ( const key in c.geometry.attributes ) {

					if ( keys.has( key ) ) {

						if ( key === 'color' ) {

							attributes[ key ] = '4x16float';

						} else if ( /^uv/.test( key ) ) {

							attributes[ key ] = 'vec2f';

						} else {

							attributes[ key ] = 'vec4f';

						}

					}

				}

			}

		} );

	}

	updateUvSampleFunction() {

		// TODO: eventually it may be best to pack the uvs into an array in the
		// attribute struct so they can be sampled via array index but TSL structs
		// make this difficult at the moment. It may break down when a uv channel
		// unused, as well.
		const { structs, fns } = this;

		// generate the switch cases for the uv channels
		const cases = [];
		let fallback = null;
		structs.attributes.membersLayout.forEach( ( { name } ) => {

			if ( /^uv/.test( name ) ) {

				const channel = name === 'uv' ? 0 : Number( name.replace( /^uv/, '' ) );
				cases.push( /* wgsl */`
					case ${ channel }u: {

						return vertexData.${ name }.xy;

					}
				` );

				if ( fallback === null ) {

					fallback = `vertexData.${ name }.xy`;

				}

			}

		} );

		fns.getUvFromChannel = wgslTagFn/* wgsl */`
			fn getUvFromChannel( vertexData: ${ structs.attributes }, packed: i32 ) -> vec2f {

				// the uv channel is packed into bits 22-24 of the "*Map" descriptor
				let channel = u32( ( packed >> 22 ) & 0x7 );
				switch ( channel ) {

					${ cases.join( '\n' ) }
					default: {

						return ${ fallback ?? 'vec2f( 0.0 )' };

					}

				}

			}
		`;

	}

	updateColorSampleFn() {

		// create a function for retrieving the color from the vertex data instance. If the struct does not include
		// color then return white.
		const { structs, fns } = this;
		const hasColor = Boolean( structs.attributes.membersLayout.find( ( { name } ) => name === 'color' ) );
		if ( hasColor ) {

			fns.getColor = wgslTagFn/* wgsl */`
				fn getColor( vertexData: ${ structs.attributes } ) -> vec4f {

					return vertexData.color;

				}
			`;

		} else {

			fns.getColor = wgslTagFn/* wgsl */`
				fn getColor( vertexData: ${ structs.attributes } ) -> vec4f {

					return vec4f( 1.0 );

				}
			`;

		}

	}

	useTransparencyRaycastFn() {

		const { storage, fns } = this;

		// the shading model decides how a material's surfaces are hit and its volume traversed
		const getHitOpacity = contextProxyFn( 'shadingModel.fns.getHitOpacity' );
		const getHitTransmission = contextProxyFn( 'shadingModel.fns.getHitTransmission' );
		const getMaterialMedium = contextProxyFn( 'shadingModel.fns.getMaterialMedium' );

		// the object being traversed, set when the ray is transformed into its space
		const currentObjectIndex = uint().toVar( 'bvh_objectIndex' );
		const scratchRayScalar = float( 1.0 ).toVar( 'bvh_rayScalar' );

		// the object's record with its matrices at the path's time
		fns.getObjectRecord = wgslTagFn/* wgsl */`
			fn getObjectRecord( objectIndex: u32 ) -> ${ this.structs.objectRecord } {

				var object = ${ storage.objects }[ objectIndex ];
				if ( object.moving != 0u ) {

					object.matrixWorld = ${ getMotionMatrixFn }( objectIndex, ${ traceTime } );
					object.inverseMatrixWorld = ${ getAffineInverseFn }( object.matrixWorld );

				}

				return object;

			}
		`;

		// the object's world to local matrix at the path's time, for the traversal
		const getObjectInverseMatrix = wgslTagFn/* wgsl */`
			fn getObjectInverseMatrix( objectIndex: u32 ) -> mat4x4f {

				if ( ${ storage.objects }[ objectIndex ].moving == 0u ) {

					return ${ storage.objects }[ objectIndex ].inverseMatrixWorld;

				}

				return ${ getAffineInverseFn }( ${ getMotionMatrixFn }( objectIndex, ${ traceTime } ) );

			}
		`;

		// sets the path's time, which the kernels call before tracing its rays with the moving objects
		fns.setTraceTime = wgslTagFn/* wgsl */`
			fn setTraceTime( time: f32 ) -> void {

				${ traceTime } = time;

			}
		`;

		// the world to local matrix the traversal transforms rays with
		const inverseMatrixWorld = selectFeature(
			'MOTION',
			wgslTagCode/* wgsl */`${ getObjectInverseMatrix }( objectIndex )`,
			wgslTagCode/* wgsl */`${ storage.objects }[ objectIndex ].inverseMatrixWorld`,
		);

		// the world distance at which the ray enters the bounds, or - 1 when it misses them
		const rayBoundsDistance = wgslTagFn/* wgsl */`
			fn rayBoundsDistance( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct } ) -> f32 {

				let boundsMin = vec3( bounds.min[0], bounds.min[1], bounds.min[2] );
				let boundsMax = vec3( bounds.max[0], bounds.max[1], bounds.max[2] );

				// avoid 0 * infinity for rays parallel to a slab and on its boundary, as in three-mesh-bvh
				let parallel = ray.direction == vec3f( 0.0 );
				if ( any( parallel & ( ( ray.origin < boundsMin ) | ( ray.origin > boundsMax ) ) ) ) {

					return - 1.0;

				}

				let invDir = 1.0 / select( ray.direction, vec3f( 1.0 ), parallel );
				let tMinPlane = ( boundsMin - ray.origin ) * invDir;
				let tMaxPlane = ( boundsMax - ray.origin ) * invDir;

				// parallel axes never limit the slab interval
				const FLT_MAX = 3.402823e38;
				let tMinHit = select( min( tMinPlane, tMaxPlane ), vec3f( - FLT_MAX ), parallel );
				let tMaxHit = select( max( tMinPlane, tMaxPlane ), vec3f( FLT_MAX ), parallel );

				let t0 = max( max( tMinHit.x, tMinHit.y ), tMinHit.z );
				let t1 = min( min( tMaxHit.x, tMaxHit.y ), tMaxHit.z );

				let dist = max( t0, 0.0 );
				if ( t1 < dist ) {

					return - 1.0;

				}

				return dist * ${ scratchRayScalar };

			}
		`;

		// the traversal shared by the first hit and shadow rays, bounded by the ray's "maxDist" - 0 means unbounded
		const raycastOptions = {
			shapeStruct: rayStruct,
			resultStruct: intersectionResultStruct,

			boundsOrderFn: wgslTagFn/* wgsl */`
				fn getBoundsOrder( ray: ${ rayStruct }, splitAxis: u32, node: ${ bvhNodeStruct } ) -> bool {

					return ray.direction[ splitAxis ] >= 0.0;

				}
			`,
			intersectsBoundsFn: wgslTagFn/* wgsl */`
				fn rayIntersectsBounds( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ intersectionResultStruct }> ) -> u32 {

					let dist = ${ rayBoundsDistance }( ray, bounds );
					if ( dist < 0.0 ) {

						return 0u;

					} else if ( ray.maxDist > 0.0 && dist >= ray.maxDist ) {

						return 0u;

					} else if ( result.didHit && dist >= result.dist ) {

						return 0u;

					} else {

						return 1u;

					}

				}

			`,
			transformShapeFn: wgslTagFn/* wgsl */`
				fn transformRay( ray: ptr<function, ${ rayStruct }>, objectIndex: u32 ) -> bool {

					let toLocal = ${ inverseMatrixWorld };
					ray.origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
					ray.direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;

					let len = length( ray.direction );
					ray.direction /= len;
					${ scratchRayScalar } = 1.0 / len;
					${ currentObjectIndex } = objectIndex;
					return true;

				}
			`,
			transformResultFn: wgslTagFn/* wgsl */`
				fn transformResult( hit: ptr<function, ${ intersectionResultStruct }>, objectIndex: u32 ) -> void {

					let toLocal = ${ inverseMatrixWorld };
					hit.normal = normalize( ( transpose( toLocal ) * vec4f( hit.normal, 0.0 ) ).xyz );
					hit.objectIndex = objectIndex;

				}
			`,
			resetShapeFn: wgslTagFn/* wgsl */`
				fn resetRayScalar( objectIndex: u32 ) -> void {

					${ scratchRayScalar } = 1.0;

				}
			`,
		};

		// the nearest hit on the material's visible side, past fully transparent and alpha tested surfaces
		fns.raycastFirstHit = this.getShapecastFn( {
			...raycastOptions,
			name: 'raycastFirstHit',
			intersectRangeFn: wgslTagFn/* wgsl */`
				fn intersectRange( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ intersectionResultStruct }> ) -> u32 {

					var didHit = false;
					for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

						let indices = ${ fns.getTriangleIndices }( ti, indexOffset );
						let a = ${ fns.getVertexPosition }( indices.x, attributesOffset );
						let b = ${ fns.getVertexPosition }( indices.y, attributesOffset );
						let c = ${ fns.getVertexPosition }( indices.z, attributesOffset );

						var triResult = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );
						triResult.dist *= ${ scratchRayScalar };
						if ( triResult.didHit && ( ray.maxDist <= 0.0 || triResult.dist < ray.maxDist ) && ( ! result.didHit || triResult.dist < result.dist ) ) {

							// partial opacity is resolved at surface processing, but faces on the side the material
							// doesn't render, fully transparent and alpha tested surfaces are skipped here
							let object = ${ storage.objects }[ ${ currentObjectIndex } ];
							let opacity = ${ getHitOpacity }( object.materialIndex, object.color.a, indices, attributesOffset, triResult.barycoord, triResult.side );
							if ( opacity <= 0.0 ) {

								continue;

							}

							result.didHit = true;
							result.dist = triResult.dist;
							result.normal = triResult.normal;
							result.side = triResult.side;
							result.barycoord = triResult.barycoord;
							result.indices = vec4u( indices, ti );

							didHit = true;

						}

					}

					return select( ${ NOT_INTERSECTED }u, ${ INTERSECTED }u, didHit );

				}
			`,
		} );

		// shadow rays hit both sides, pass through the objects not visible to them and partially transparent
		// surfaces, and stop at the first opaque hit
		// TODO: shadow rays could use a thinner result struct with only the occlusion fields, building the
		// shared bounds test and result transform for each struct
		fns.raycastShadow = this.getShapecastFn( {
			...raycastOptions,
			name: 'raycastShadow',
			intersectRangeFn: wgslTagFn/* wgsl */`
				fn intersectShadowRange( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ intersectionResultStruct }> ) -> u32 {

					for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

						let indices = ${ fns.getTriangleIndices }( ti, indexOffset );
						let a = ${ fns.getVertexPosition }( indices.x, attributesOffset );
						let b = ${ fns.getVertexPosition }( indices.y, attributesOffset );
						let c = ${ fns.getVertexPosition }( indices.z, attributesOffset );

						var triResult = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );
						triResult.dist *= ${ scratchRayScalar };
						if ( triResult.didHit && ( ray.maxDist <= 0.0 || triResult.dist < ray.maxDist ) ) {

							let object = ${ storage.objects }[ ${ currentObjectIndex } ];

							// pass fog volume boundaries, in any order: entering adds the fog's optical depth back from
							// the fog shadow distance, and leaving takes it away
							${ ifFeature( 'FOG' )/* wgsl */`
								let medium = ${ getMaterialMedium }( object.materialIndex );
								if ( medium.fogVolume ) {

									let depth = medium.extinction * ( ${ getFogShadowDistanceFn }( ray.maxDist ) - triResult.dist );
									result.fogDepth += select( - depth, depth, triResult.side > 0.0 );
									continue;

								}
							` }

							// faces on either side block the light, past fully transparent and alpha tested surfaces
							let opacity = ${ getHitOpacity }( object.materialIndex, object.color.a, indices, attributesOffset, triResult.barycoord, 0.0 );
							if ( opacity <= 0.0 ) {

								continue;

							}

							// skip the objects not visible to shadow rays. Record the share of bsdf rays this face
							// would stop on the side the material renders: all of them if it's opaque, its opacity if
							// it's partially transparent, less the share it transmits, which bsdf rays pass
							if ( object.visibleToShadowRays == 0u ) {

								let sideOpacity = ${ getHitOpacity }( object.materialIndex, object.color.a, indices, attributesOffset, triResult.barycoord, triResult.side );
								let transmission = ${ getHitTransmission }( object.materialIndex, indices, attributesOffset, triResult.barycoord );
								result.skippedOcclusion += ( 1.0 - result.skippedOcclusion ) * sideOpacity * ( 1.0 - transmission );
								continue;

							}

							// pass partially transparent surfaces, each blocking its opacity's share of the light still
							// getting through, just as bsdf rays pass them by chance
							if ( opacity < 1.0 ) {

								result.occlusion += ( 1.0 - result.occlusion ) * opacity;
								continue;

							}

							// the first opaque hit ends the whole traversal
							result.didHit = true;
							return ${ STOP_TRAVERSAL }u;

						}

					}

					return ${ NOT_INTERSECTED }u;

				}
			`,
		} );

		// The nearest volume hit past "minDist"
		fns.raycastVolumeHit = this.getShapecastFn( {
			name: 'raycastVolumeHit',
			shapeStruct: rayStruct,
			resultStruct: volumeHitStruct,

			boundsOrderFn: raycastOptions.boundsOrderFn,
			intersectsBoundsFn: wgslTagFn/* wgsl */`
				fn volumeRayIntersectsBounds( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ volumeHitStruct }> ) -> u32 {

					let dist = ${ rayBoundsDistance }( ray, bounds );
					if ( dist < 0.0 || ( result.didHit && dist >= result.dist ) ) {

						return 0u;

					}

					return 1u;

				}
			`,
			intersectRangeFn: wgslTagFn/* wgsl */`
				fn intersectVolumeRange( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ volumeHitStruct }> ) -> u32 {

					let object = ${ storage.objects }[ ${ currentObjectIndex } ];

					var didHit = false;
					for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

						let indices = ${ fns.getTriangleIndices }( ti, indexOffset );
						let a = ${ fns.getVertexPosition }( indices.x, attributesOffset );
						let b = ${ fns.getVertexPosition }( indices.y, attributesOffset );
						let c = ${ fns.getVertexPosition }( indices.z, attributesOffset );

						var triResult = ${ intersectRayTriangle }( ray, a, b, c, 0.0 );
						triResult.dist *= ${ scratchRayScalar };
						if ( ! triResult.didHit || triResult.dist <= result.minDist || ( result.didHit && triResult.dist >= result.dist ) ) {

							continue;

						}

						// fully transparent and alpha tested surfaces on either side are passed
						let opacity = ${ getHitOpacity }( object.materialIndex, object.color.a, indices, attributesOffset, triResult.barycoord, 0.0 );
						if ( opacity <= 0.0 ) {

							continue;

						}

						result.didHit = true;
						result.materialIndex = object.materialIndex;
						result.dist = triResult.dist;
						result.side = triResult.side;

						didHit = true;

					}

					return select( ${ NOT_INTERSECTED }u, ${ INTERSECTED }u, didHit );

				}
			`,
			// objects that aren't volumes are skipped
			transformShapeFn: wgslTagFn/* wgsl */`
				fn transformVolumeRay( ray: ptr<function, ${ rayStruct }>, objectIndex: u32 ) -> bool {

					let isVolume = ${ getMaterialMedium }( ${ storage.objects }[ objectIndex ].materialIndex ).volume;
					return isVolume && ${ raycastOptions.transformShapeFn }( ray, objectIndex );

				}
			`,
			resetShapeFn: raycastOptions.resetShapeFn,
		} );

	}

	async update() {

		this.updateUvAttributesFromScene();
		this.sharedIndexGeometries = getSharedIndexGeometries( this.objects );

		// the material indices are written with the object records from the shading model's current materials.
		// Call "updateMaterialIndices" after updating its materials
		const { bvh } = this;
		this._resetMotion();
		await super.update();

		// nothing was built when a later "update" or "dispose" cancelled this one
		if ( this.bvh === bvh ) {

			return;

		}

		this._applyMotion();

		// build the channel -> uv lookup now that the geometry struct (and its uv members) exist
		this.updateUvSampleFunction();
		this.updateColorSampleFn();

		this.bvhMap.clear();
		this.useTransparencyRaycastFn();

	}

	updateTransforms() {

		// the first "update" writes them
		if ( this.bvh !== null ) {

			this._resetMotion();
			super.updateTransforms();
			this._applyMotion();

		}

	}

	_resetMotion() {

		this._hasMovingObjects = false;
		this._motionCache.clear();

	}

	// applies the motion of the records just written: the "MOTION" feature, which the kernels need rebuilding for when it
	// changes
	_applyMotion() {

		this.features.setUsed( 'MOTION', this._hasMovingObjects || this._cameraMoving );
		this._motionCache.clear();

	}

	/**
	 * Reads the camera's motion over the shutter, from where it is to its end matrix from "getEndMatrix", asked with
	 * `instanceId` -1. Camera rays move between both poses at their path's time. Updates the "MOTION" feature.
	 * @param {Object3D} camera
	 */
	updateCameraMotion( camera ) {

		const { cameraMotion, getEndMatrix } = this;
		const moving = getEndMatrix !== null && Boolean( getEndMatrix( camera, - 1, _endMatrix ) );
		if ( moving ) {

			decomposeMotion( camera.matrixWorld, _endMatrix, _cameraStart, _cameraEnd );
			cameraMotion.startPosition.value.copy( _cameraStart.position );
			cameraMotion.startQuaternion.value.copy( _cameraStart.quaternion );
			cameraMotion.startScale.value.copy( _cameraStart.scale );
			cameraMotion.inverseStartLinear.value.setFromMatrix4( camera.matrixWorld ).invert();
			cameraMotion.endPosition.value.copy( _cameraEnd.position );
			cameraMotion.endQuaternion.value.copy( _cameraEnd.quaternion );
			cameraMotion.endScale.value.copy( _cameraEnd.scale );
			this.cameraMotionBounds = getMotionBounds( _cameraStart, _cameraEnd );

		} else {

			this.cameraMotionBounds = null;

		}

		cameraMotion.moving.value = moving ? 1 : 0;
		this._cameraMoving = moving;
		this.features.setUsed( 'MOTION', this._hasMovingObjects || moving );

	}

	setShadingModel( shadingModel ) {

		this.shadingModel = shadingModel;
		this.updateMaterialIndices();

	}

	updateMaterialIndices() {

		// the first "update" writes them with the object records
		const objectsStorage = this.storage.objects.proxyNode;
		if ( objectsStorage === null ) {

			return;

		}

		this.getAllObjectInfo().forEach( info => {

			this.writeMaterialData( info, info.objectIndex, objectsStorage.value.array.buffer );

		} );
		objectsStorage.value.needsUpdate = true;

	}

	// returns the material associated with the bvh group
	getMaterial( { object, group } ) {

		const { material, geometry } = object;
		return Array.isArray( material ) ? material[ geometry.groups[ group ].materialIndex ] : material;

	}

	// adds whether the object record is visible to the object info
	// TODO: remove once three-mesh-bvh reports "visible" in the object info (three-mesh-bvh#1029)
	_getObjectInfoAt( objectIndex ) {

		const records = this.storage.objects.proxyNode.value.array;
		return {
			...super._getObjectInfoAt( objectIndex ),
			visible: records[ objectIndex * this.structs.objectRecord.getLength() + RECORD_VISIBLE_WORD ] !== 0,
		};

	}

	// calls back with each triangle of an object in world space and the triangle's index
	// TODO: use a public function instead of "_getObjectInfoAt" once three-mesh-bvh has one
	forEachTriangle( objectIndex, callback ) {

		const { storage, attributeLayout } = this;
		const { indexOffset, attributesOffset, primitiveOffset, primitiveCount } = this._getObjectInfoAt( objectIndex );
		const indices = storage.geometry.proxyNode.value.array;
		const attributes = new Float32Array( indices.buffer, indices.byteOffset, indices.length );
		const records = storage.objects.proxyNode.value.array;
		_recordMatrix.fromArray( new Float32Array( records.buffer, records.byteOffset, records.length ), objectIndex * this.structs.objectRecord.getLength() );

		// the position of the first vertex in the packed attributes
		const { stride, members } = attributeLayout;
		const positionsOffset = attributesOffset + members.find( ( { name } ) => name === 'position' ).offset;

		const { a, b, c } = _triangle;
		for ( let i = primitiveOffset; i < primitiveOffset + primitiveCount; i ++ ) {

			const i3 = indexOffset + i * 3;
			a.fromArray( attributes, positionsOffset + indices[ i3 ] * stride ).applyMatrix4( _recordMatrix );
			b.fromArray( attributes, positionsOffset + indices[ i3 + 1 ] * stride ).applyMatrix4( _recordMatrix );
			c.fromArray( attributes, positionsOffset + indices[ i3 + 2 ] * stride ).applyMatrix4( _recordMatrix );
			callback( _triangle, i );

		}

	}

	writeMaterialData( info, writeOffset, targetBuffer ) {

		// write material data to the object record
		const { shadingModel } = this;
		const { object, instanceId } = info;

		const recordOffset = writeOffset * this.structs.objectRecord.getLength();
		const recordBufferU32 = new Uint32Array( targetBuffer );

		// hide the object when there is no material, and show it again once there is
		const index = shadingModel.getMaterialIndex( this.getMaterial( info ) );
		recordBufferU32[ recordOffset + RECORD_VISIBLE_WORD ] = index !== - 1 && isObjectVisible( object, instanceId ) ? 1 : 0;

		// save the material index
		recordBufferU32[ recordOffset + RECORD_MATERIAL_INDEX_WORD ] = index;

		// write color
		// TODO: note that both BatchedMesh and InstancedMesh "getColorAt" functions throw
		// if colors have not been defined.
		if ( object.isInstancedMesh && object.instanceColor ) {

			object.getColorAt( instanceId, _colorVec );
			_colorVec.w = 1.0;

		} else if ( object.isBatchedMesh && object._colorsTexture ) {

			object.getColorAt( instanceId, _colorVec );

		} else {

			_colorVec.setScalar( 1 );

		}

		_colorVec.toArray( new Float32Array( targetBuffer ), recordOffset + RECORD_COLOR_WORD );

	}

	writeObjectRecord( info, premultiplyMatrix, writeOffset, targetBuffer ) {

		super.writeObjectRecord( info, premultiplyMatrix, writeOffset, targetBuffer );
		this.writeMaterialData( info, writeOffset, targetBuffer );

		// whether shadow rays see the object
		const recordBufferU32 = new Uint32Array( targetBuffer );
		recordBufferU32[ writeOffset * this.structs.objectRecord.getLength() + RECORD_VISIBLE_TO_SHADOW_RAYS_WORD ] = info.object.visibleToShadowRays === false ? 0 : 1;

		if ( this.getEndMatrix ) {

			this.writeMotionData( info, premultiplyMatrix, writeOffset, targetBuffer );

		}

	}

	// writes the poses the object moves between
	writeMotionData( info, premultiplyMatrix, writeOffset, targetBuffer ) {

		const recordOffset = writeOffset * this.structs.objectRecord.getLength();
		const recordBufferF32 = new Float32Array( targetBuffer );
		const recordBufferU32 = new Uint32Array( targetBuffer );

		const motion = this._getMotion( info.object, info.instanceId, premultiplyMatrix );
		if ( motion === null ) {

			recordBufferU32[ recordOffset + RECORD_MOVING_WORD ] = 0;
			return;

		}

		const { start, end } = motion;
		recordBufferU32[ recordOffset + RECORD_MOVING_WORD ] = 1;
		start.position.toArray( recordBufferF32, recordOffset + RECORD_START_POSITION_WORD );
		start.quaternion.toArray( recordBufferF32, recordOffset + RECORD_START_QUATERNION_WORD );
		end.position.toArray( recordBufferF32, recordOffset + RECORD_END_POSITION_WORD );
		end.quaternion.toArray( recordBufferF32, recordOffset + RECORD_END_QUATERNION_WORD );

		// mat3x3f columns are padded to four words
		for ( let column = 0; column < 3; column ++ ) {

			for ( let row = 0; row < 3; row ++ ) {

				recordBufferF32[ recordOffset + RECORD_START_SCALE_WORD + column * 4 + row ] = start.scale.elements[ column * 3 + row ];
				recordBufferF32[ recordOffset + RECORD_END_SCALE_WORD + column * 4 + row ] = end.scale.elements[ column * 3 + row ];

			}

		}

		this._hasMovingObjects = true;

	}

	// Returns the poses an object instance moves between in the bvh frame "inverseMatrixWorld" maps into, with its top
	// level bounds, or null when it doesn't move. Computed once per instance for the bounds and records being written
	_getMotion( object, instanceId, inverseMatrixWorld ) {

		let motions = this._motionCache.get( object );
		if ( ! motions ) {

			motions = [];
			this._motionCache.set( object, motions );

		}

		if ( motions[ instanceId ] !== undefined ) {

			return motions[ instanceId ];

		}

		// the instance index for instanced and batched meshes, whose end matrix includes the instance's
		const isInstance = object.isInstancedMesh || object.isBatchedMesh;
		let motion = null;
		if ( this.getEndMatrix( object, isInstance ? instanceId : - 1, _endMatrix ) ) {

			if ( isInstance ) {

				object.getMatrixAt( instanceId, _startMatrix );
				_startMatrix.premultiply( object.matrixWorld );

			} else {

				_startMatrix.copy( object.matrixWorld );

			}

			const start = { position: new Vector3(), quaternion: new Quaternion(), scale: new Matrix3() };
			const end = { position: new Vector3(), quaternion: new Quaternion(), scale: new Matrix3() };
			decomposeMotion( _startMatrix.premultiply( inverseMatrixWorld ), _endMatrix.premultiply( inverseMatrixWorld ), start, end );
			motion = { start, end, ...getMotionBounds( start, end ) };

		}

		motions[ instanceId ] = motion;
		return motion;

	}

	// grows a moving object's cluster bounds to hold it over the shutter: the cluster at each sampled time, plus the
	// margin for the arcs between them at the cluster's farthest corner from the object's origin
	_adjustClusterBounds( object, instanceId, localBox, inverseMatrixWorld, target ) {

		const motion = this._getMotion( object, instanceId, inverseMatrixWorld );
		if ( motion === null ) {

			return;

		}

		expandByMotion( localBox, motion, target );

	}

	getBVH( object, instanceId, rangeTarget ) {

		// Meshes posed by bones or morph targets without a BVH, and geometries sharing their index, are built here over a
		// copy of the index, which the build reorders. Each posed mesh needs its own BVH for its pose even when it shares
		// its geometry. These are kept here rather than set as "boundsTree", which has to match the geometry's own index.
		const { bvhMap, sharedIndexGeometries } = this;
		const { geometry } = object;
		const isPosed = object.isSkinnedMesh || Boolean( object.morphTargetInfluences );
		if ( isPosed ? ! object.boundsTree : sharedIndexGeometries.has( geometry ) ) {

			const key = isPosed ? object : geometry;
			if ( ! bvhMap.has( key ) ) {

				const indexCopyGeometry = getIndexCopyGeometry( geometry );
				let indexCopyBVH;
				if ( isPosed ) {

					// "copy" takes the source's geometry, so the index copy is set after. The copy uses the mesh's
					// skeleton and morph target influences, so the BVH is built in its current pose
					const indexCopyMesh = object.isSkinnedMesh ? new SkinnedMesh() : new Mesh();
					indexCopyMesh.copy( object, false );
					indexCopyMesh.geometry = indexCopyGeometry;
					indexCopyBVH = new SkinnedMeshBVH( indexCopyMesh, { strategy: SAH, targetLeafSize: 5 } );

				} else {

					indexCopyBVH = new MeshBVH( indexCopyGeometry, { strategy: SAH, targetLeafSize: 5 } );

				}

				bvhMap.set( key, {
					bvh: indexCopyBVH,
					range: {
						start: 0,
						count: indexCopyGeometry.index.count,
						vertexStart: 0,
						vertexCount: indexCopyGeometry.attributes.position.count,
					},
				} );

			}

			const data = bvhMap.get( key );
			Object.assign( rangeTarget, data.range );
			return data.bvh;

		}

		const bvh = super.getBVH( object, instanceId, rangeTarget );
		if ( bvhMap.has( bvh ) ) {

			const data = bvhMap.get( bvh );
			Object.assign( rangeTarget, data.range );
			return data.bvh;

		} else if ( bvh.indirect ) {

			// "indirect" bvhs are not supported since they cannot be unpacked in a way tht will allow for coherent material indices
			const proxyGeometry = new BufferGeometry();
			proxyGeometry.attributes = bvh.geometry.attributes;
			proxyGeometry.groups = bvh.geometry.groups;

			let array;
			if ( bvh.geometry.index ) {

				array = bvh.geometry.index.array.slice( rangeTarget.start, rangeTarget.count + rangeTarget.start );

			} else {

				const { start, count } = rangeTarget;
				array = new Uint32Array( count );
				for ( let i = 0, l = rangeTarget.count; i < l; i ++ ) {

					array[ i ] = start + i;

				}

			}

			proxyGeometry.index = new BufferAttribute( array, 1 );
			rangeTarget.start = 0;

			let newBVH;
			if ( bvh instanceof SkinnedMeshBVH ) {

				const sourceMesh = bvh.mesh;
				// "copy" takes the source's geometry, whose index the build would reorder, so the proxy is set after
				const clonedMesh = new SkinnedMesh();
				clonedMesh.copy( sourceMesh );
				clonedMesh.geometry = proxyGeometry;
				clonedMesh.matrixWorld
					.copy( sourceMesh.matrixWorld )
					.decompose( clonedMesh.position, clonedMesh.quaternion, clonedMesh.scale );

				newBVH = new SkinnedMeshBVH( clonedMesh, { strategy: SAH, targetLeafSize: 5 } );

			} else {

				newBVH = new MeshBVH( proxyGeometry, { strategy: SAH, targetLeafSize: 5 } );

			}

			bvhMap.set( bvh, { bvh: newBVH, range: { ...rangeTarget } } );
			return newBVH;

		} else {

			return bvh;

		}

	}

}
