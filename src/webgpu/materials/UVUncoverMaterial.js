/** @import { Texture } from 'three/webgpu' */
/** @import { PathtracerBVHComputeData } from '../nodes/PathtracerBVHComputeData.js' */
import { NoBlending, NodeMaterial } from 'three/webgpu';
import { expression, screenCoordinate, texture, unpackOctahedralToNormal } from 'three/tsl';
import { rayIntersectionResultStruct, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { getBasisFromNormalFunc, offsetRayOriginFunc } from '../nodes/utils.wgsl.js';

/**
 * Moves the points of a `UVSurfaceTexture` that are just inside another object to its outside. Texels at the edge of an object
 * are partly covered by it, and would be black if their point were under it.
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
					if ( didHit && hit.side < 0.0 ) {

						let point = ray.origin + ray.direction * hit.dist;
						result = ${ offsetRayOriginFunc }( point, ray.direction, hit.normal );
						ray.maxDist = hit.dist;

					}

				}

				return vec4f( result, position.a );

			}
		`;

		this.fragmentNode = uncoverPositionFn( screenCoordinate );

	}

}
