/** @import { Texture } from 'three/webgpu' */
import { BackSide, DoubleSide, FloatType, FrontSide, NoBlending, NodeMaterial, RedFormat } from 'three/webgpu';
import { bool, expression, ivec2, mrt, screenCoordinate, texture, textureLoad, unpackOctahedralToNormal } from 'three/tsl';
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

// how much closer a hidden side has to be than a rendered one, so sides in the same place count as a tie
const TIE_EPSILON = 1e-3;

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

		// whether rays hit only the hidden sides, or only the rendered ones
		const hitsHidden = bool( false ).toVar( 'uncover_hitsHidden' );
		const getHitOpacity = wgslTagFn/* wgsl */`
			fn getSideOpacity( materialIndex: u32, objectAlpha: f32, indices: vec3u, attributesOffset: u32, barycoord: vec3f, side: f32 ) -> f32 {

				let isHidden = side == ${ linearTextureLoadFn }( ${ hiddenSidesNode }, materialIndex ).r;
				return select( 0.0, 1.0, isHidden == ${ hitsHidden } );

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

				// find the nearest way out in four directions along the surface
				var result = position.xyz;
				var ray: ${ rayStruct };
				ray.origin = ${ offsetRayOriginFunc }( position.xyz, normal, normal );
				ray.maxDist = position.a;
				for ( var i = 0; i < 4; i ++ ) {

					ray.direction = select( basis[ 0 ], basis[ 1 ], i >= 2 ) * select( 1.0, - 1.0, i % 2 == 1 );

					var hiddenHit: ${ intersectionResultStruct };
					${ hitsHidden } = true;
					let didHitHidden = ${ raycastFirstHit }( ray, false, &hiddenHit );

					var renderedHit: ${ intersectionResultStruct };
					${ hitsHidden } = false;
					let didHitRendered = ${ raycastFirstHit }( ray, false, &renderedHit );

					// the point is inside an object if a hidden side is the closest. A tie is a front and back in the same place
					let isInside = didHitHidden && ( ! didHitRendered || hiddenHit.dist < ( 1.0 - ${ TIE_EPSILON } ) * renderedHit.dist );
					if ( isInside ) {

						let point = ray.origin + ray.direction * hiddenHit.dist;
						result = ${ offsetRayOriginFunc }( point, ray.direction, hiddenHit.normal );
						ray.maxDist = hiddenHit.dist;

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
