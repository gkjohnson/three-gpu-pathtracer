/** @import { Object3D } from 'three/webgpu' */
import { Camera } from 'three/webgpu';
import { PI, expression, texture, unpackOctahedralToNormal } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { cameraSurfaceStruct } from '../nodes/structs.wgsl.js';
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

		// gets the surface at a texel, or returns false if it's empty
		this.getTexelSurface = wgslTagFn/* wgsl */`
			fn getTexelSurface( pixel: vec2u, sample: vec2f, resolution: vec2f, surface: ptr<function, ${ cameraSurfaceStruct }> ) -> bool {

				// the low res preview has fewer pixels than the atlas has texels, and pixel rows are flipped
				let dims = vec2f( textureDimensions( ${ positions }, 0 ) );
				let scaled = floor( ( vec2f( pixel ) + 0.5 ) * dims / resolution );
				let texel = vec2i( vec2f( scaled.x, dims.y - 1.0 - scaled.y ) );

				let position = textureLoad( ${ positions }, texel, 0 );
				let encodedNormals = textureLoad( ${ normals }, texel, 0 );
				surface.position = position.xyz;
				surface.faceNormal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.xy', 'vec2' ) ) };
				surface.normal = ${ unpackOctahedralToNormal( expression( 'encodedNormals.zw', 'vec2' ) ) };

				// a white surface seen from above. The color cancels the divide by PI in diffuse shading
				surface.view = surface.normal;
				surface.color = vec3f( ${ PI } );
				surface.roughness = 1.0;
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
