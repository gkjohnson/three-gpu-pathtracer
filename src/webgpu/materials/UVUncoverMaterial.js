/** @import { Texture } from 'three/webgpu' */
/** @import { PathtracerBVHComputeData } from '../nodes/PathtracerBVHComputeData.js' */
import { BackSide, DoubleSide, FloatType, FrontSide, NoBlending, NodeMaterial, RedFormat } from 'three/webgpu';
import { expression, screenCoordinate, texture, unpackOctahedralToNormal } from 'three/tsl';
import { rayIntersectionResultStruct, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { getBasisFromNormalFunc, linearTextureLoadFn, offsetRayOriginFunc } from '../nodes/utils.wgsl.js';

const HIDDEN_SIDES = {
	[ FrontSide ]: - 1,
	[ BackSide ]: 1,
	[ DoubleSide ]: 0,
};

/**
 * Moves the points of a `UVSurfaceTexture` that are just inside another object to its outside. Texels at the edge of an object
 * are partly covered by it, and would be black if their point were under it. Objects with double sided materials are skipped,
 * since they can be open and have no inside.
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

		// the side of each material that isn't rendered: 1 for the front, - 1 for the back, or 0 for neither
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

				// look along the surface in four directions for the nearest object the point is inside of
				var result = position.xyz;
				var ray: ${ rayStruct };
				ray.origin = ${ offsetRayOriginFunc }( position.xyz, normal, normal );
				ray.maxDist = position.a;
				for ( var i = 0; i < 4; i ++ ) {

					ray.direction = select( basis[ 0 ], basis[ 1 ], i >= 2 ) * select( 1.0, - 1.0, i % 2 == 1 );

					var hit = ${ rayIntersectionResultStruct }();
					let didHit = ${ bvhData.fns.raycastBothSides }( ray, &hit );
					if ( didHit ) {

						// a side that isn't rendered is only hit from inside of the object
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

		this.fragmentNode = uncoverPositionFn( screenCoordinate );

	}

	dispose() {

		super.dispose();
		this._hiddenSides.dispose();

	}

}
