import {
	DataTexture,
	EquirectangularReflectionMapping,
	FloatType,
	LinearFilter,
	LinearMipMapLinearFilter,
	RGBAFormat,
	RepeatWrapping,
	NodeMaterial,
	QuadMesh,
	RenderTarget,
} from 'three/webgpu';
import { cubeTexture, uv } from 'three/tsl';
import { equirectUvToDirection } from '../webgpu/BlurredEnvMapGenerator.js';

class CubeToEquirectMaterial extends NodeMaterial {

	constructor() {

		super();

		// the cube texture node flips the x axis for non render target cube maps itself
		this.envMapNode = cubeTexture( null, equirectUvToDirection( uv() ) );
		this.colorNode = this.envMapNode;
		this.toneMapped = false;
		this.depthWrite = false;
		this.depthTest = false;

	}

}

export class CubeToEquirectGenerator {

	constructor( renderer ) {

		this._renderer = renderer;
		this._quad = new QuadMesh( new CubeToEquirectMaterial() );

	}

	generate( source, width = null, height = null ) {

		if ( ! source.isCubeTexture ) {

			throw new Error( 'CubeToEquirectMaterial: Source can only be cube textures.' );

		}

		const image = source.images[ 0 ];
		const renderer = this._renderer;
		const quad = this._quad;

		// determine the dimensions if not provided
		if ( width === null ) {

			width = 4 * image.height;

		}

		if ( height === null ) {

			height = 2 * image.height;

		}

		const target = new RenderTarget( width, height, {
			type: FloatType,
			colorSpace: image.colorSpace,
		} );

		quad.material.envMapNode.value = source;

		// save state and render the contents
		const currentTarget = renderer.getRenderTarget();
		const currentAutoClear = renderer.autoClear;
		renderer.autoClear = true;
		renderer.setRenderTarget( target );
		quad.render( renderer );
		renderer.setRenderTarget( currentTarget );
		renderer.autoClear = currentAutoClear;

		// produce the data texture, copied on the GPU. "dataReady" set to false allocates it without uploading any data
		const result = new DataTexture( null, width, height, RGBAFormat, FloatType );
		result.minFilter = LinearMipMapLinearFilter;
		result.magFilter = LinearFilter;
		result.wrapS = RepeatWrapping;
		result.wrapT = RepeatWrapping;
		result.mapping = EquirectangularReflectionMapping;
		result.source.dataReady = false;
		result.needsUpdate = true;

		renderer.copyTextureToTexture( target.texture, result );
		target.dispose();

		return result;

	}

	dispose() {

		this._quad.material.dispose();

	}

}
