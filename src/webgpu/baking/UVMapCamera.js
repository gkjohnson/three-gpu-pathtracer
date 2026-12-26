/** @import { Object3D } from 'three/webgpu' */
import { Camera, StructTypeNode } from 'three/webgpu';
import { expression, texture, unpackOctahedralToNormal } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { UVSurfaceTexture } from './UVSurfaceTexture.js';

// the surface at a texel, in world space
export const texelSurfaceStruct = new StructTypeNode( {
	position: 'vec3f',
	normal: 'vec3f',
	faceNormal: 'vec3f',
}, 'TexelSurface' );

/**
 * Base class for the baking cameras. Each pixel is a texel of the meshes' "uv1" atlas, and its path starts from the surface
 * there. Subclasses provide the "fn" of `getCameraRayFn`.
 */
export class UVMapCamera extends Camera {

	/**
	 * @param {Object3D} root - The meshes to bake, sharing one "uv1" atlas.
	 */
	constructor( root ) {

		super();

		this.root = root;
		this.surfaceTexture = new UVSurfaceTexture();

		const { positionTexture, normalTexture } = this.surfaceTexture;
		const positions = texture( positionTexture ).setSampler( false );
		const normals = texture( normalTexture ).setSampler( false );

		// gets the surface at a texel, or returns false if it's empty
		this.getTexelSurface = wgslTagFn/* wgsl */`
			fn getTexelSurface( pixel: vec2u, sample: vec2f, resolution: vec2f, surface: ptr<function, ${ texelSurfaceStruct }> ) -> bool {

				// the low res preview has fewer pixels than the atlas has texels, and pixel rows are flipped
				let dims = vec2f( textureDimensions( ${ positions }, 0 ) );
				let scaled = floor( ( vec2f( pixel ) + 0.5 ) * dims / resolution );
				let texel = vec2i( vec2f( scaled.x, dims.y - 1.0 - scaled.y ) );

				let position = textureLoad( ${ positions }, texel, 0 );
				let encodedNormals = textureLoad( ${ normals }, texel, 0 );
				surface.position = position.xyz;
				surface.faceNormal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.xy', 'vec2' ) ) };
				surface.normal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.zw', 'vec2' ) ) };
				return position.a > 0.0;

			}
		`;

	}

	getCameraRayFn() {

		const { root, surfaceTexture } = this;

		return {

			// called when the scene, camera or size changes
			update: pathTracer => {

				// the BVH isn't built yet when this is set before a scene
				const { _renderer, _context, _size } = pathTracer;
				if ( _size.x !== 0 && _size.y !== 0 && _context.bvhData.bvh !== null ) {

					surfaceTexture.update( _renderer, root, _context, _size );

				}

				return false;

			},
		};

	}

	dispose() {

		this.surfaceTexture.dispose();

	}

}
