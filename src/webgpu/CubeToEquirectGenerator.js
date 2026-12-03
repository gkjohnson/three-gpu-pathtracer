/** @import { CubeTexture, Texture, WebGPURenderer } from 'three/webgpu' */
import { RenderTarget, FloatType, RGBAFormat, NodeMaterial, QuadMesh } from 'three/webgpu';
import { cubeTexture, uv } from 'three/tsl';
import { equirectUvToDirection } from './BlurredEnvMapGenerator.js';

/**
 * Draws a cube texture into an equirectangular render target.
 */
export class CubeToEquirectGenerator {

	/**
	 * @param {WebGPURenderer} renderer
	 */
	constructor( renderer ) {

		this.renderer = renderer;

		this._cubeNode = cubeTexture( null, equirectUvToDirection( uv() ) );

		const material = new NodeMaterial();
		material.colorNode = this._cubeNode;
		material.toneMapped = false;

		this.quad = new QuadMesh( material );
		this.renderTarget = new RenderTarget( 1, 1, { type: FloatType, format: RGBAFormat, depthBuffer: false } );

	}

	/**
	 * Frees every GPU resource held by the generator.
	 */
	dispose() {

		this.quad.material.dispose();
		this.renderTarget.dispose();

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

		const { renderTarget, quad, renderer } = this;

		// faces of HDR cube maps are data textures rather than images
		const face = source.images[ 0 ];
		const size = face.image ? face.image.height : face.height;
		width = width ?? 4 * size;
		height = height ?? 2 * size;

		renderTarget.setSize( width, height );
		this._cubeNode.value = source;

		const prevTarget = renderer.getRenderTarget();
		renderer.setRenderTarget( renderTarget );
		quad.render( renderer );
		renderer.setRenderTarget( prevTarget );

		this._cubeNode.value = null;

		return renderTarget.texture;

	}

}
