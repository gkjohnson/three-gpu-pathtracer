/** @import { Object3D } from 'three/webgpu' */
import { Camera } from 'three/webgpu';
import { expression, texture, unpackOctahedralToNormal } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { UVSurfaceTexture } from './UVSurfaceTexture.js';

/**
 * Base class for the baking cameras. Each pixel is a texel of the meshes' uv atlas, and its path starts from the surface
 * there. Subclasses provide the "fn" or "surfaceFn" of `getCameraRayFn`.
 */
export class UVMapCamera extends Camera {

	/**
	 * @param {Object3D} root - The meshes to bake, sharing one uv atlas.
	 */
	constructor( root ) {

		super();

		this.root = root;
		this.surfaceTexture = new UVSurfaceTexture();

		// the uv set of the atlas, 1 for "uv1"
		this.channel = 1;

		const { positionTexture, normalTexture } = this.surfaceTexture;
		const positions = texture( positionTexture ).setSampler( false );
		const normals = texture( normalTexture ).setSampler( false );

		// gets the world space point at a texel, or returns false if it's empty
		this.getTexelPoint = wgslTagFn/* wgsl */`
			fn getTexelPoint(
				pixel: vec2u,
				resolution: vec2f,
				position: ptr<function, vec3f>,
				normal: ptr<function, vec3f>,
				faceNormal: ptr<function, vec3f>
			) -> bool {

				// the low res preview has fewer pixels than the atlas has texels, and pixel rows are flipped
				let dims = vec2f( textureDimensions( ${ positions }, 0 ) );
				let scaled = floor( ( vec2f( pixel ) + 0.5 ) * dims / resolution );
				let texel = vec2i( vec2f( scaled.x, dims.y - 1.0 - scaled.y ) );

				let encodedPosition = textureLoad( ${ positions }, texel, 0 );
				let encodedNormals = textureLoad( ${ normals }, texel, 0 );
				*position = encodedPosition.xyz;
				*faceNormal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.xy', 'vec2' ) ) };
				*normal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.zw', 'vec2' ) ) };
				return encodedPosition.a > 0.0;

			}
		`;

	}

	getCameraRayFn() {

		const { root, surfaceTexture } = this;

		return {

			// called when the scene, camera or size changes
			update: pathTracer => {

				// the BVH isn't built yet when this is set before a scene
				const { renderer, _context, _size } = pathTracer;
				if ( _size.x !== 0 && _size.y !== 0 && _context.bvhData.bvh !== null ) {

					surfaceTexture.update( renderer, root, _context, _size, this.channel );

				}

				return false;

			},
		};

	}

	dispose() {

		this.surfaceTexture.dispose();

	}

}
