/** @import { Node } from 'three/webgpu' */
import { DoubleSide, NoBlending, NodeMaterial, TangentSpaceNormalMap, Vector2 } from 'three/webgpu';
import {
	faceDirection, materialReference, modelWorldMatrix, mrt, normalLocal, normalWorld, normalWorldGeometry, packNormalToOctahedral,
	positionLocal, positionWorld, uv, varying, vec4,
} from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// triangles thinner than this have no usable normal
const DEGENERATE_EPSILON = 1e-5;

/**
 * Draws a mesh at its uvs and outputs its world position and normals. Takes a `normalMap` or `normalNode`. Also outputs the
 * offset from the position to the curve the vertex normals describe, so the triangles don't show in the shadows.
 */
export class UVSurfaceMaterial extends NodeMaterial {

	// the uv set to draw with, 1 for "uv1"
	get uvChannel() {

		return this._uvChannel;

	}

	set uvChannel( v ) {

		if ( this._uvChannel !== v ) {

			this._uvChannel = v;
			this.needsUpdate = true;

		}

	}

	/**
	 * @param {Node} shift - How far to shift the mesh in clip space.
	 */
	constructor( shift ) {

		super();

		this._uvChannel = 1;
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

		// the tangent plane at each vertex, blended across the triangle
		const getTangentPlane = wgslTagFn/* wgsl */`
			fn getTangentPlane( position: vec3f, normal: vec3f ) -> vec4f {

				let unitNormal = normalize( normal );
				return vec4f( unitNormal, - dot( unitNormal, position ) );

			}
		`;

		// returns the offset onto the curve, the face normal and the shading normal
		const getSurface = wgslTagFn/* wgsl */`
			fn getSurface(
				localPosition: vec3f, worldMatrix: mat4x4f, tangentPlane: vec4f, vertexNormal: vec3f, shadingNormal: vec3f,
				faceDirection: f32, side: f32, isFlat: f32,
			) -> mat3x3f {

				// relative to the object for precision
				let position = ( worldMatrix * vec4f( localPosition, 0.0 ) ).xyz;
				let dx = dpdx( position );
				let dy = - dpdy( position );
				let triangleNormal = cross( dx, dy );
				if ( length( triangleNormal ) <= ${ DEGENERATE_EPSILON } * length( dx ) * length( dy ) ) {

					discard;

				}

				let faceNormal = side * faceDirection * normalize( triangleNormal );
				if ( isFlat != 0.0 ) {

					return mat3x3f( vec3f( 0.0 ), faceNormal, faceNormal );

				}

				// three.js flips the normal on back faces, so flip it back
				let normal = side * faceDirection * shadingNormal;

				// solve for the curve, exact for spheres and cylinders
				let normalLength = length( tangentPlane.xyz );
				let height = - dot( tangentPlane, vec4f( localPosition, 1.0 ) ) / ( 1.0 + normalLength );
				let offset = ( worldMatrix * vec4f( height * tangentPlane.xyz / normalLength, 0.0 ) ).xyz;

				// stay on the triangle if the curve is below it
				if ( dot( offset, faceNormal ) <= 0.0 ) {

					return mat3x3f( vec3f( 0.0 ), faceNormal, normal );

				}

				return mat3x3f( offset, side * vertexNormal, normal );

			}
		`;

		const getTexelRadius = wgslTagFn/* wgsl */`
			fn getTexelRadius( position: vec3f ) -> f32 {

				return 0.5 * ( length( dpdx( position ) ) + length( dpdy( position ) ) );

			}
		`;

		const surface = getSurface(
			positionLocal, modelWorldMatrix, varying( getTangentPlane( positionLocal, normalLocal ) ), normalWorldGeometry, normalWorld,
			faceDirection, materialReference( 'surfaceSide', 'float' ), materialReference( 'isFlat', 'float' ),
		).toVar();
		this.fragmentNode = mrt( {
			position: vec4( positionWorld, getTexelRadius( positionWorld ) ),
			normal: vec4( packNormalToOctahedral( surface.element( 1 ) ), packNormalToOctahedral( surface.element( 2 ) ) ),
			curveOffset: vec4( surface.element( 0 ), 1 ),
		} );
		this._shift = shift;

	}

	// Used rather than "vertexNode", which makes three.js lose the surface's position that normal maps need.
	setupModelViewProjection() {

		return wgslTagFn/* wgsl */`
			fn getAtlasPosition( uv: vec2f, shift: vec2f ) -> vec4f {

				let position = vec2f( uv.x, 1.0 - uv.y ) * 2.0 - 1.0;
				return vec4f( position + shift, 0.0, 1.0 );

			}
		`( uv( this.uvChannel ), this._shift );

	}

}
