/** @import { CubeTexture, Texture, WebGPURenderer } from 'three/webgpu' */
import { RenderTarget, FloatType, RGBAFormat, NodeMaterial, QuadMesh } from 'three/webgpu';
import { cubeTexture, uv } from 'three/tsl';
import { equirectUvToDirection } from '../webgpu/BlurredEnvMapGenerator.js';

/**
 * Draws a cube texture into an equirectangular render target.
 */
export class CubeToEquirectGenerator {

	/**
	 * @param {WebGPURenderer} renderer
	 */
	constructor( renderer ) {

		this._renderer = renderer;
		this._cubeNode = cubeTexture( null, equirectUvToDirection( uv() ) );

		const material = new NodeMaterial();
		material.colorNode = this._cubeNode;
		material.toneMapped = false;

		this._quad = new QuadMesh( material );
		this._target = new RenderTarget( 1, 1, { type: FloatType, format: RGBAFormat, depthBuffer: false } );

	}

	/**
	 * Renders the cube texture to the generator's render target.
	 *
	 * @param {CubeTexture} source
	 * @param {number} [width=null] - Output width. Defaults to four times the face size.
	 * @param {number} [height=null] - Output height. Defaults to twice the face size.
	 * @returns {Texture} The render target's texture, owned by the generator and overwritten on the next call.
	 */
	generate( source, width = null, height = null ) {

		if ( ! source.isCubeTexture ) {

			throw new Error( 'CubeToEquirectGenerator: Source can only be cube textures.' );

		}

		const renderer = this._renderer;
		const quad = this._quad;
		const target = this._target;

		// faces of HDR cube maps are data textures rather than images
		const face = source.images[ 0 ];
		const size = face.image ? face.image.height : face.height;
		target.setSize( width ?? 4 * size, height ?? 2 * size );
		this._cubeNode.value = source;

		// save state and render the contents
		const currentTarget = renderer.getRenderTarget();
		const currentAutoClear = renderer.autoClear;
		renderer.autoClear = true;
		renderer.setRenderTarget( target );
		quad.render( renderer );
		renderer.setRenderTarget( currentTarget );
		renderer.autoClear = currentAutoClear;

		this._cubeNode.value = null;

		return target.texture;

	}

	/**
	 * Frees every GPU resource held by the generator.
	 */
	dispose() {

		this._quad.material.dispose();
		this._target.dispose();

	}

}
