/** @import { Node } from 'three/webgpu' */
import { DoubleSide, NoBlending, NodeMaterial, TangentSpaceNormalMap, Vector2 } from 'three/webgpu';
import {
	Fn, faceDirection, materialReference, modelNormalMatrix, modelWorldMatrix, mrt, normalLocal, normalWorld, normalWorldGeometry,
	packNormalToOctahedral, positionLocal, positionWorld, uv, varying, vec3, vec4,
} from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// triangles thinner than this have no usable normal
const DEGENERATE_EPSILON = 1e-5;

// roundings smaller than this, relative to the object's size, are only float error
const ROUNDING_EPSILON = 1e-5;

// places a vertex at its uv
const getAtlasPositionFn = wgslTagFn/* wgsl */`
	fn getAtlasPosition( uv: vec2f, shift: vec2f ) -> vec4f {

		let position = vec2f( uv.x, 1.0 - uv.y ) * 2.0 - 1.0;
		return vec4f( position + shift, 0.0, 1.0 );

	}
`;

// gets the normal of the flat triangle in world space
const getFaceNormalFn = wgslTagFn/* wgsl */`
	fn getFaceNormal( localPosition: vec3f, normalMatrix: mat3x3f, worldMatrix: mat4x4f, faceDirection: f32, side: f32 ) -> vec3f {

		let dx = dpdx( localPosition );
		let dy = - dpdy( localPosition );
		let localNormal = cross( dx, dy );

		// skip triangles with no area
		if ( length( localNormal ) <= ${ DEGENERATE_EPSILON } * length( dx ) * length( dy ) ) {

			discard;

		}

		// the triangle can be flipped in the atlas or by a mirrored object
		let winding = faceDirection * sign( determinant( worldMatrix ) );
		return side * winding * normalize( normalMatrix * normalize( localNormal ) );

	}
`;

// three.js flips the normal on back faces, so flip it back
const getShadingNormalFn = wgslTagFn/* wgsl */`
	fn getShadingNormal( normal: vec3f, faceNormal: vec3f, faceDirection: f32, side: f32, isFlat: f32 ) -> vec3f {

		return select( side * faceDirection * normal, faceNormal, isFlat != 0.0 );

	}
`;

// Gets a row of a vertex's tangent plane, which "getRounding" uses blended across the triangle. Positions are relative to the
// object for precision.
const getTangentPlaneFn = wgslTagFn/* wgsl */`
	fn getTangentPlane( localPosition: vec3f, localNormal: vec3f, normalMatrix: mat3x3f, worldMatrix: mat4x4f, row: i32 ) -> vec4f {

		let normal = normalize( normalMatrix * localNormal );
		let position = ( worldMatrix * vec4f( localPosition, 0.0 ) ).xyz;
		return normal[ row ] * vec4f( normal, - dot( normal, position ) );

	}
`;

// Gets the offset from the flat triangle to the round surface its vertex normals describe, or zero where that's below the
// triangle. The point is moved onto the tangent plane of each vertex, and the three are blended.
const getRoundingFn = wgslTagFn/* wgsl */`
	fn getRounding(
		localPosition: vec3f, worldMatrix: mat4x4f, faceNormal: vec3f, planeX: vec4f, planeY: vec4f, planeZ: vec4f, isFlat: f32,
	) -> vec3f {

		let position = ( worldMatrix * vec4f( localPosition, 0.0 ) ).xyz;
		let point = vec4f( position, 1.0 );
		let offset = - vec3f( dot( planeX, point ), dot( planeY, point ), dot( planeZ, point ) );
		let isAbove = dot( offset, faceNormal ) > ${ ROUNDING_EPSILON } * length( position );
		return select( vec3f( 0.0 ), offset, isFlat == 0.0 && isAbove );

	}
`;

// gets the normal of the round surface where the point was moved onto it, or the flat triangle's
const getRoundedNormalFn = wgslTagFn/* wgsl */`
	fn getRoundedNormal( vertexNormal: vec3f, faceNormal: vec3f, rounding: vec3f, side: f32 ) -> vec3f {

		return select( faceNormal, side * normalize( vertexNormal ), any( rounding != vec3f( 0.0 ) ) );

	}
`;

// gets how far a texel reaches from its center in world space
const getTexelRadiusFn = wgslTagFn/* wgsl */`
	fn getTexelRadius( position: vec3f ) -> f32 {

		return 0.5 * ( length( dpdx( position ) ) + length( dpdy( position ) ) );

	}
`;

/**
 * Draws a mesh at its "uv1" and outputs its world position and normals. Takes a `normalMap` or `normalNode`. Positions are
 * moved onto the round surface the vertex normals describe, so the triangles don't show in the shadows.
 */
export class UVSurfaceMaterial extends NodeMaterial {

	/**
	 * @param {Node} shift - How far to shift the mesh in clip space.
	 */
	constructor( shift ) {

		super();

		this.normalMap = null;
		this.normalMapType = TangentSpaceNormalMap;
		this.normalScale = new Vector2( 1, 1 );

		// - 1 for back sided surfaces, which are lit from behind
		this.surfaceSide = 1;

		// For flat shading, or a mesh with no normals. three.js doesn't build a new shader when an "is" property changes.
		this.isFlat = false;

		// triangles can face either way in the atlas
		this.side = DoubleSide;
		this.blending = NoBlending;
		this.depthTest = false;
		this.depthWrite = false;

		const side = materialReference( 'surfaceSide', 'float' );
		const isFlat = materialReference( 'isFlat', 'float' );
		const faceNormal = getFaceNormalFn( positionLocal, modelNormalMatrix, modelWorldMatrix, faceDirection, side );
		const normal = getShadingNormalFn( normalWorld, faceNormal, faceDirection, side, isFlat );

		// a mesh with no normals is flat, so any normal will do
		const vertexNormal = Fn( ( { geometry } ) => geometry.hasAttribute( 'normal' ) ? normalLocal : vec3( 0, 1, 0 ) )();
		const planes = [ 0, 1, 2 ].map( row => varying( getTangentPlaneFn( positionLocal, vertexNormal, modelNormalMatrix, modelWorldMatrix, row ) ) );
		const rounding = getRoundingFn( positionLocal, modelWorldMatrix, faceNormal, ...planes, isFlat );
		const roundedNormal = getRoundedNormalFn( normalWorldGeometry, faceNormal, rounding, side );
		this.fragmentNode = mrt( {
			position: vec4( positionWorld.add( rounding ), getTexelRadiusFn( positionWorld ) ),
			normal: vec4( packNormalToOctahedral( roundedNormal ), packNormalToOctahedral( normal ) ),
		} );
		this._shift = shift;

	}

	// Used rather than "vertexNode", which makes three.js lose the surface's position that normal maps need.
	setupModelViewProjection() {

		return getAtlasPositionFn( uv( 1 ), this._shift );

	}

}
