/** @import { Object3D } from 'three/webgpu' */
import { Camera, StructTypeNode } from 'three/webgpu';
import { texture } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { UVSurfaceTexture } from './UVSurfaceTexture.js';

// the surface at a texel, in world space
export const texelSurfaceStruct = new StructTypeNode( {
	position: 'vec3f',
	normal: 'vec3f',
	faceNormal: 'vec3f',
}, 'TexelSurface' );

const octDecode = wgslTagFn/* wgsl */`
	fn octDecode( p: vec2f ) -> vec3f {

		let z = 1.0 - abs( p.x ) - abs( p.y );
		let fold = max( - z, 0.0 );
		return normalize( vec3f( p + select( vec2f( fold ), vec2f( - fold ), p >= vec2f( 0.0 ) ), z ) );

	}
`;

/**
 * Base camera that starts each path at a texel of the meshes' shared "uv1" atlas instead of a pixel, so
 * the path tracer renders a map in uv space. Subclasses decide the ray from the texel's surface, such as
 * `AOMapCamera` and `LightmapCamera`, by adding the "fn" to what `getCameraRayFn` returns.
 */
export class UVMapCamera extends Camera {

	/**
	 * @param {Object3D} root - A mesh or hierarchy whose meshes share one "uv1" atlas, such as from three.js'
	 *   `unwrapUVs`. They don't need to be in the scene given to the tracer, which is only what the light comes from.
	 */
	constructor( root ) {

		super();

		this.root = root;
		this.surfaceTexture = new UVSurfaceTexture();

		const { positionTexture, normalTexture } = this.surfaceTexture;
		const positions = texture( positionTexture ).setSampler( false );
		const normals = texture( normalTexture ).setSampler( false );

		// finds the surface at the pixel's texel, false if there's none
		this.getTexelSurface = wgslTagFn/* wgsl */`
			fn getTexelSurface( pixel: vec2u, resolution: vec2f, surface: ptr<function, ${ texelSurfaceStruct }> ) -> bool {

				// a render smaller than the atlas, such as the low res preview, samples every few texels across all of
				// it. The tracer stores pixel rows flipped
				let dims = vec2f( textureDimensions( ${ positions }, 0 ) );
				let scaled = floor( ( vec2f( pixel ) + 0.5 ) * dims / resolution );
				let texel = vec2i( vec2f( scaled.x, dims.y - 1.0 - scaled.y ) );

				let position = textureLoad( ${ positions }, texel, 0 );
				let encodedNormals = textureLoad( ${ normals }, texel, 0 );
				surface.position = position.xyz;
				surface.faceNormal = ${ octDecode }( encodedNormals.xy );
				surface.normal = ${ octDecode }( encodedNormals.zw );
				return position.a > 0.0;

			}
		`;

	}

	getCameraRayFn() {

		const { root, surfaceTexture } = this;

		return {

			// called by the tracer when the scene, its transforms or the size change
			update: pathTracer => {

				const { x, y } = pathTracer._size;
				if ( x !== 0 && y !== 0 ) {

					surfaceTexture.update( pathTracer._renderer, root, x, y );

				}

				return false;

			},
			onBeforeSample: pathTracer => surfaceTexture.draw( pathTracer._renderer ),
		};

	}

	dispose() {

		this.surfaceTexture.dispose();

	}

}
