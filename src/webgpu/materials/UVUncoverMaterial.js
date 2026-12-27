/** @import { Texture } from 'three/webgpu' */
import { BackSide, DoubleSide, FloatType, FrontSide, NoBlending, NodeMaterial, RedFormat } from 'three/webgpu';
import { expression, ivec2, mrt, screenCoordinate, texture, textureLoad, unpackOctahedralToNormal } from 'three/tsl';
import { rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { intersectionResultStruct } from '../nodes/PathtracerBVHComputeData.js';
import { getBasisFromNormalFunc, linearTextureLoadFn, offsetRayOriginFunc } from '../nodes/utils.wgsl.js';

// the side that isn't rendered, or 0 for none
const HIDDEN_SIDES = {
	[ FrontSide ]: - 1,
	[ BackSide ]: 1,
	[ DoubleSide ]: 0,
};

// how far above the surface rays start, as a share of the texel's radius, to clear its curve
const START_HEIGHT = 0.25;

// how far before a surface a ray back from it starts, as a share of the distance to it
const START_EPSILON = 1e-3;

/**
 * Moves points that are just inside an object out of it, so they don't bake black, and copies the normals. Double sided
 * objects are skipped.
 */
export class UVUncoverMaterial extends NodeMaterial {

	/**
	 * @param {Texture} positionTexture - World positions, with the radius of the texel in alpha.
	 * @param {Texture} normalTexture
	 * @param {Object} context - The path tracer's kernel context.
	 */
	constructor( positionTexture, normalTexture, { bvhData, shadingModel } ) {

		super();

		this.blending = NoBlending;
		this.depthTest = false;
		this.depthWrite = false;

		const hiddenSides = Float32Array.from( shadingModel.materials, ( { side } ) => HIDDEN_SIDES[ side ] );
		this._hiddenSides = new LinearDataTexture( hiddenSides, 1, RedFormat, FloatType );

		const hiddenSidesNode = texture( this._hiddenSides );
		const { raycastFirstHit } = bvhData.fns;
		const positions = texture( positionTexture ).setSampler( false );
		const normals = texture( normalTexture ).setSampler( false );

		// rays only hit the sides that are rendered
		const getHitOpacity = wgslTagFn/* wgsl */`
			fn getSideOpacity( materialIndex: u32, objectAlpha: f32, indices: vec3u, attributesOffset: u32, barycoord: vec3f, side: f32 ) -> f32 {

				return select( 1.0, 0.0, side == ${ linearTextureLoadFn }( ${ hiddenSidesNode }, materialIndex ).r );

			}
		`;

		const uncoverPositionFn = wgslTagFn/* wgsl */`
			fn uncoverPosition( coord: vec2f ) -> vec4f {

				let texel = vec2i( coord );
				let position = textureLoad( ${ positions }, texel, 0 );
				if ( position.a <= 0.0 ) {

					return position;

				}

				let encodedNormals = textureLoad( ${ normals }, texel, 0 );
				let normal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.xy', 'vec2' ) ) };
				let basis = ${ getBasisFromNormalFunc }( normal );
				let origin = position.xyz + ${ START_HEIGHT } * position.a * normal;

				// find the nearest way out in four directions along the surface
				var result = position.xyz;
				var maxDist = position.a;
				for ( var i = 0; i < 4; i ++ ) {

					let direction = select( basis[ 0 ], basis[ 1 ], i >= 2 ) * select( 1.0, - 1.0, i % 2 == 1 );
					var ray: ${ rayStruct };
					var hit: ${ intersectionResultStruct };

					// how far it's clear from the inside
					var clearDist = maxDist;
					ray.origin = origin;
					ray.direction = direction;
					ray.maxDist = maxDist;
					if ( ${ raycastFirstHit }( ray, false, &hit ) ) {

						clearDist = ( 1.0 - ${ START_EPSILON } ) * hit.dist;

					}

					// the point is inside an object if something is in the way on the way back
					ray.origin = origin + clearDist * direction;
					ray.direction = - direction;
					ray.maxDist = clearDist;
					hit = ${ intersectionResultStruct }();
					if ( ${ raycastFirstHit }( ray, false, &hit ) ) {

						maxDist = clearDist - hit.dist;
						result = ${ offsetRayOriginFunc }( position.xyz + maxDist * direction, direction, hit.normal );

					}

				}

				return vec4f( result, position.a );

			}
		`;

		this.fragmentNode = mrt( {
			position: uncoverPositionFn( screenCoordinate ).context( { shadingModel: { fns: { getHitOpacity } } } ),
			normal: textureLoad( normalTexture, ivec2( screenCoordinate ) ),
		} );

	}

	dispose() {

		super.dispose();
		this._hiddenSides.dispose();

	}

}
