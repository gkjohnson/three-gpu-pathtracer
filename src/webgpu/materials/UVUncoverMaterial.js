/** @import { Texture } from 'three/webgpu' */
/** @import { PathtracerBVHComputeData } from '../nodes/PathtracerBVHComputeData.js' */
import { BackSide, DoubleSide, FloatType, FrontSide, NoBlending, NodeMaterial, RedFormat } from 'three/webgpu';
import { expression, ivec2, mrt, screenCoordinate, texture, textureLoad, unpackOctahedralToNormal } from 'three/tsl';
import { rayIntersectionResultStruct, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { getBasisFromNormalFunc, linearTextureLoadFn, offsetRayOriginFunc } from '../nodes/utils.wgsl.js';

// the side that isn't rendered, or 0 for none
const HIDDEN_SIDES = {
	[ FrontSide ]: - 1,
	[ BackSide ]: 1,
	[ DoubleSide ]: 0,
};

/**
 * Moves points that are just inside an object out of it, so they don't bake black, and copies the normals. Double sided
 * objects are skipped.
 */
export class UVUncoverMaterial extends NodeMaterial {

	/**
	 * @param {Texture} positionTexture - World positions, with the radius of the texel in alpha.
	 * @param {Texture} normalTexture
	 * @param {PathtracerBVHComputeData} bvhData - The path traced scene.
	 */
	constructor( positionTexture, normalTexture, bvhData ) {

		super();

		this.blending = NoBlending;
		this.depthTest = false;
		this.depthWrite = false;

		const hiddenSides = Float32Array.from( bvhData.shadingModel.materials, ( { side } ) => HIDDEN_SIDES[ side ] );
		this._hiddenSides = new LinearDataTexture( hiddenSides, 1, RedFormat, FloatType );

		const hiddenSidesNode = texture( this._hiddenSides );
		const { objects } = bvhData.storage;
		const positions = texture( positionTexture ).setSampler( false );
		const normals = texture( normalTexture ).setSampler( false );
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

					var hit = ${ rayIntersectionResultStruct }();
					let didHit = ${ bvhData.fns.raycastBothSides }( ray, &hit );
					if ( didHit ) {

						// hidden sides are only hit from inside
						let materialIndex = ${ objects }[ hit.objectIndex ].materialIndex;
						if ( hit.side == ${ linearTextureLoadFn }( ${ hiddenSidesNode }, materialIndex ).r ) {

							let point = ray.origin + ray.direction * hit.dist;
							result = ${ offsetRayOriginFunc }( point, ray.direction, hit.normal );
							ray.maxDist = hit.dist;

						}

					}

				}

				return vec4f( result, position.a );

			}
		`;

		this.fragmentNode = mrt( {
			position: uncoverPositionFn( screenCoordinate ),
			normal: textureLoad( normalTexture, ivec2( screenCoordinate ) ),
		} );

	}

	dispose() {

		super.dispose();
		this._hiddenSides.dispose();

	}

}
