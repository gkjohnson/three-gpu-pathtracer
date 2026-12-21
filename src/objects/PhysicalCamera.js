import { Matrix4, PerspectiveCamera, WebGPUCoordinateSystem } from 'three';
import { uniform, PI } from 'three/tsl';
import { wgslTagFn, rayStruct, ndcToCameraRay } from 'three-mesh-bvh/webgpu';
import { rand3, RNG_INDEX_APERTURE_SAMPLE } from '../webgpu/nodes/random.wgsl.js';
import { expandByNearPlane } from '../utils/nearPlaneBounds.js';

// aperture sampling helpers
const sampleCircle = wgslTagFn/* wgsl */`
	fn sampleCircle( uv: vec2f ) -> vec2f {

		let angle = 2.0 * ${ PI } * uv.x;
		let radius = sqrt( uv.y );
		return vec2f( cos( angle ), sin( angle ) ) * radius;

	}
`;

const sampleTriangle = wgslTagFn/* wgsl */`
	fn sampleTriangle( a: vec2f, b: vec2f, c: vec2f, rIn: vec2f ) -> vec2f {

		let e1 = a - b;
		let e2 = c - b;

		var r = rIn;
		if ( r.x + r.y > 1.0 ) {

			r = vec2f( 1.0 ) - r;

		}

		return e1 * r.x + e2 * r.y;

	}
`;

const sampleRegularPolygon = wgslTagFn/* wgsl */`
	fn sampleRegularPolygon( sidesIn: i32, uvw: vec3f ) -> vec2f {

		let sides = max( sidesIn, 3 );
		let anglePerSegment = 2.0 * ${ PI } / f32( sides );
		let segment = floor( f32( sides ) * uvw.x );

		let angle1 = anglePerSegment * segment;
		let angle2 = angle1 + anglePerSegment;
		let a = vec2f( sin( angle1 ), cos( angle1 ) );
		let b = vec2f( 0.0, 0.0 );
		let c = vec2f( sin( angle2 ), cos( angle2 ) );

		return ${ sampleTriangle }( a, b, c, uvw.yz );

	}
`;

// samples an aperture shape with the given number of blades. 0 means circle
const sampleAperture = wgslTagFn/* wgsl */`
	fn sampleAperture( blades: i32, uvw: vec3f ) -> vec2f {

		if ( blades == 0 ) {

			return ${ sampleCircle }( uvw.xy );

		} else {

			return ${ sampleRegularPolygon }( blades, uvw );

		}

	}
`;

const rotateVector = wgslTagFn/* wgsl */`
	fn rotateVector( v: vec2f, t: f32 ) -> vec2f {

		let vc = cos( t );
		let vs = sin( t );
		return vec2f( v.x * vc - v.y * vs, v.x * vs + v.y * vc );

	}
`;

export class PhysicalCamera extends PerspectiveCamera {

	set bokehSize( size ) {

		this.fStop = this.getFocalLength() / size;

	}

	get bokehSize() {

		return this.getFocalLength() / this.fStop;

	}

	constructor( ...args ) {

		super( ...args );
		this.fStop = 1.4;
		this.apertureBlades = 0;
		this.apertureRotation = 0;
		this.focusDistance = 25;
		this.anamorphicRatio = 1;

	}

	copy( source, recursive ) {

		super.copy( source, recursive );

		this.fStop = source.fStop;
		this.apertureBlades = source.apertureBlades;
		this.apertureRotation = source.apertureRotation;
		this.focusDistance = source.focusDistance;
		this.anamorphicRatio = source.anamorphicRatio;

		return this;

	}

	getCameraRayFn() {

		// camera transform fields
		const cameraWorldMatrix = uniform( new Matrix4() );
		const inverseProjectionMatrix = uniform( new Matrix4() );

		// bokeh shape fields
		const focusDistance = uniform( 0 );
		const bokehSize = uniform( 0 );
		const apertureBlades = uniform( 0, 'int' );
		const apertureRotation = uniform( 0 );
		const anamorphicRatio = uniform( 1 );

		const fn = wgslTagFn/* wgsl */`
			fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

				// base ray
				let uv = ( vec2f( pixel ) + sample ) / resolution;
				let ndc = uv * 2.0 - vec2f( 1.0 );
				*ray = ${ ndcToCameraRay }( ndc, ${ cameraWorldMatrix }, ${ inverseProjectionMatrix } );

				// camera state
				let forward = normalize( ( ${ cameraWorldMatrix } * vec4f( 0.0, 0.0, - 1.0, 0.0 ) ).xyz );
				let cameraOrigin = ( ${ cameraWorldMatrix } * vec4f( 0.0, 0.0, 0.0, 1.0 ) ).xyz;

				// depth of field
				// measure focus distance from the camera origin along the optical axis so the focal
				// surface is a flat plane perpendicular to the camera forward vector rather than a sphere
				let focalPoint = cameraOrigin + ray.direction * ( ${ focusDistance } / dot( ray.direction, forward ) );
				let nearDistance = dot( ray.origin - cameraOrigin, forward );

				// sample the aperture shape
				let shapeUVW = ${ rand3 }( ${ RNG_INDEX_APERTURE_SAMPLE } );
				var apertureSample = ${ sampleAperture }( ${ apertureBlades }, shapeUVW );
				apertureSample *= ${ bokehSize } * 0.5 * 1e-3;

				// rotate + squash the sample for anamorphic apertures
				apertureSample =
					${ rotateVector }( apertureSample, ${ apertureRotation } )
					* vec2f( ${ anamorphicRatio }, 1.0 / ${ anamorphicRatio } );

				// aim from the aperture through the focal point, starting on the near plane like the base ray
				ray.origin = cameraOrigin + ( ${ cameraWorldMatrix } * vec4f( apertureSample, 0.0, 0.0 ) ).xyz;
				ray.direction = normalize( focalPoint - ray.origin );
				ray.origin += ray.direction * ( nearDistance / dot( ray.direction, forward ) );

				return true;

			}
		`;

		const update = () => {

			this.coordinateSystem = WebGPUCoordinateSystem;
			this.updateMatrixWorld();
			this.updateProjectionMatrix();

			cameraWorldMatrix.value.copy( this.matrixWorld );
			inverseProjectionMatrix.value.copy( this.projectionMatrixInverse );

			focusDistance.value = this.focusDistance;
			bokehSize.value = this.bokehSize;
			apertureBlades.value = this.apertureBlades;
			apertureRotation.value = this.apertureRotation;
			anamorphicRatio.value = this.anamorphicRatio;
			return false;

		};

		// the near plane, widened by the aperture
		const getRayOriginBounds = ( target, boundsToWorld ) => {

			const aperture = this.bokehSize * 0.5 * 1e-3 * Math.max( this.anamorphicRatio, 1 / this.anamorphicRatio );
			boundsToWorld.copy( this.matrixWorld );
			return expandByNearPlane( this, target ).expandByScalar( aperture );

		};

		return { fn, update, getRayOriginBounds };

	}

}
