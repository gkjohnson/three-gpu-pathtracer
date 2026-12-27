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

// how far above the surface the rays along it start, as a share of the texel's radius
const LIFT = 0.25;

// how far from the surface the ray that looks for touching ones starts, as a share of the offset other rays start with
const CONTACT_OFFSET = 1 / 8;

// how much farther along a ray another surface still counts as being in the same place
const SAME_PLACE_EPSILON = 1e-3;

/**
 * Moves points onto the curve of their surface, as far as nothing is in the way. Then moves points that are just inside an
 * object out of it, so they don't bake black, and copies the normals. Double sided objects are skipped.
 */
export class UVUncoverMaterial extends NodeMaterial {

	/**
	 * @param {Texture} positionTexture - World positions, with the radius of the texel in alpha.
	 * @param {Texture} normalTexture
	 * @param {Texture} curveOffsetTexture - Offsets from the positions to the curve of their surface.
	 * @param {Object} context - The path tracer's kernel context.
	 */
	constructor( positionTexture, normalTexture, curveOffsetTexture, { bvhData, shadingModel } ) {

		super();

		this.blending = NoBlending;
		this.depthTest = false;
		this.depthWrite = false;

		const hiddenSides = Float32Array.from( shadingModel.materials, ( { side } ) => HIDDEN_SIDES[ side ] );
		this._hiddenSides = new LinearDataTexture( hiddenSides, 1, RedFormat, FloatType );

		const hiddenSidesNode = texture( this._hiddenSides );
		const positions = texture( positionTexture ).setSampler( false );
		const normals = texture( normalTexture ).setSampler( false );
		const curveOffsets = texture( curveOffsetTexture ).setSampler( false );

		// the sides that "raycastFirstHit" hits: the rendered ones, or the hidden ones
		const hitsHidden = bool( false ).toVar( 'uncover_hitsHidden' );
		const getHitOpacity = wgslTagFn/* wgsl */`
			fn getSideOpacity( materialIndex: u32, objectAlpha: f32, indices: vec3u, attributesOffset: u32, barycoord: vec3f, side: f32 ) -> f32 {

				let isHidden = side == ${ linearTextureLoadFn }( ${ hiddenSidesNode }, materialIndex ).r;
				return select( 0.0, 1.0, isHidden == ${ hitsHidden } );

			}
		`;

		const { raycastFirstHit } = bvhData.fns;

		// whether a ray starts inside an object, so it hits a hidden side before any that's rendered
		const isInsideFn = wgslTagFn/* wgsl */`
			fn isInside( ray: ${ rayStruct }, hit: ptr<function, ${ intersectionResultStruct }> ) -> bool {

				${ hitsHidden } = true;
				if ( ! ${ raycastFirstHit }( ray, false, hit ) ) {

					return false;

				}

				// a leaf with separate triangles for its front and back has both in the same place, and no inside
				var renderedRay = ray;
				renderedRay.maxDist = hit.dist * ( 1.0 + ${ SAME_PLACE_EPSILON } );

				var renderedHit: ${ intersectionResultStruct };
				${ hitsHidden } = false;
				return ! ${ raycastFirstHit }( renderedRay, false, &renderedHit );

			}
		`;

		const uncoverPositionFn = wgslTagFn/* wgsl */`
			fn uncoverPosition( coord: vec2f ) -> vec4f {

				let texel = vec2i( coord );
				var position = textureLoad( ${ positions }, texel, 0 );
				if ( position.a <= 0.0 ) {

					return position;

				}

				let encodedNormals = textureLoad( ${ normals }, texel, 0 );
				let normal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.xy', 'vec2' ) ) };
				let basis = ${ getBasisFromNormalFunc }( normal );

				let rayOffset = ${ offsetRayOriginFunc }( position.xyz, normal, normal ) - position.xyz;
				let curveOffset = textureLoad( ${ curveOffsets }, texel, 0 ).xyz;
				var height = length( curveOffset );
				var direction = normal;
				if ( height > 0.0 ) {

					direction = curveOffset / height;

				}

				// move onto the curve, or halfway to a surface that's in the way, such as a floor the object stands on
				let clearance = 2.0 * length( rayOffset );
				var gap = 2.0 * clearance;
				var hit: ${ intersectionResultStruct };
				var ray: ${ rayStruct };
				ray.origin = position.xyz + ${ CONTACT_OFFSET } * rayOffset;
				ray.direction = direction;
				ray.maxDist = 2.0 * height + gap;
				if ( ${ raycastFirstHit }( ray, false, &hit ) ) {

					height = min( height, 0.5 * hit.dist );
					gap = hit.dist - height;

				}

				position += vec4f( height * direction, 0.0 );

				// back away from a surface that touches this one, so a baked ray doesn't start past it
				var result = position.xyz + min( gap - clearance, 0.0 ) * direction;

				// find the nearest way out in four directions along the surface, from high enough to clear its curve
				ray.origin = position.xyz + ${ LIFT } * position.a * normal;
				ray.maxDist = position.a;
				for ( var i = 0; i < 4; i ++ ) {

					ray.direction = select( basis[ 0 ], basis[ 1 ], i >= 2 ) * select( 1.0, - 1.0, i % 2 == 1 );

					hit = ${ intersectionResultStruct }();
					if ( ${ isInsideFn }( ray, &hit ) ) {

						let point = position.xyz + ray.direction * hit.dist;
						result = ${ offsetRayOriginFunc }( point, ray.direction, hit.normal );
						ray.maxDist = hit.dist;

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
