import { SRGBColorSpace } from 'three/webgpu';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { AtlasTexture } from './AtlasTexture.js';

// An atlas per color space. sRGB textures have their own so the hardware decodes them before filtering
export class ColorSpaceAtlasTexture {

	get pageCount() {

		return this.linearAtlas.pageCount + this.srgbAtlas.pageCount;

	}

	constructor() {

		// TODO: share one sampler between the atlases once three.js no longer binds one for every texture
		const linearAtlas = new AtlasTexture( {}, 'Linear' );
		const srgbAtlas = new AtlasTexture( { colorSpace: SRGBColorSpace }, 'Srgb' );
		this.linearAtlas = linearAtlas;
		this.srgbAtlas = srgbAtlas;

		// bit 30 of a texture's descriptor is set for the sRGB atlas
		this.sampleTexel = wgslTagFn/* wgsl */`

			fn sampleTexel( uv: vec2f, packed: i32, lod: f32 ) -> vec4f {

				let srgb = ( packed >> 30 ) & 0x1;
				if ( srgb == 1 ) {

					return ${ srgbAtlas.sampleTexel }( uv, packed, lod );

				} else {

					return ${ linearAtlas.sampleTexel }( uv, packed, lod );

				}

			}
		`;

		this.getTextureSize = wgslTagFn/* wgsl */`

			fn getTextureSize( packed: i32 ) -> vec2f {

				let srgb = ( packed >> 30 ) & 0x1;
				if ( srgb == 1 ) {

					return ${ srgbAtlas.getTextureSize }( packed );

				} else {

					return ${ linearAtlas.getTextureSize }( packed );

				}

			}
		`;

	}

	// the atlas a texture is packed into
	getAtlas( texture ) {

		return texture.colorSpace === SRGBColorSpace ? this.srgbAtlas : this.linearAtlas;

	}

	// whether the texture is one the atlases' functions read
	isAtlasTexture( texture ) {

		return [ this.linearAtlas, this.srgbAtlas ].some( atlas => texture === atlas.texture || texture === atlas.textureInfo );

	}

	setTextures( renderer, textures ) {

		const { linearAtlas, srgbAtlas } = this;
		linearAtlas.setTextures( renderer, textures.filter( t => this.getAtlas( t ) === linearAtlas ) );
		srgbAtlas.setTextures( renderer, textures.filter( t => this.getAtlas( t ) === srgbAtlas ) );

	}

	dispose() {

		this.linearAtlas.dispose();
		this.srgbAtlas.dispose();

	}

}
