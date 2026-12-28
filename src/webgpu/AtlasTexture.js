import {
	MeshBasicMaterial,
	RenderTarget,
	NoToneMapping,
	QuadMesh,
	NoBlending,
	Color,
	Matrix3,
	DataTexture,
	RGBAIntegerFormat,
	UnsignedIntType,
	SRGBColorSpace,
} from 'three/webgpu';
import { texture } from 'three/tsl';
import { sampleTexelFunc, getTextureSizeFunc } from './nodes/utils.wgsl.js';
import { getTextureHash } from '../core/utils/sceneUpdateUtils.js';

const _prevClearColor = new Color();
const _prevMatrix = new Matrix3();

// TODO: consider adding a "waste map"
// TODO: consider using "best fit"

// Skyline rectangle packing (bottom-left, no waste map).
// A "skyline" is an array of contiguous segments { x, y, width } that always
// spans [ 0, pageWidth ] and describes the upper contour of placed rectangles.
// Each rect is placed where its top edge is lowest ( leftmost on ties ).
//
// Reference: Jukka Jylänki, "A Thousand Ways to Pack the Bin - A Practical
// Approach to Two-Dimensional Rectangle Bin Packing" (2010), the Skyline
// Bottom-Left (SkylineBL) heuristic. See also Sean Barrett's stb_rect_pack.h:
// https://github.com/nothings/stb/blob/master/stb_rect_pack.h

// Resting y for a w-wide rect whose left edge sits at nodes[ i ].x. The rect
// bridges every segment it spans and rests on the tallest of them. Returns -1
// if it would run off the right edge.
function skylineFit( nodes, i, w, pageWidth ) {

	const x = nodes[ i ].x;
	if ( x + w > pageWidth ) {

		return - 1;

	}

	let widthLeft = w;
	let y = 0;
	let j = i;
	while ( widthLeft > 0 ) {

		// defensive: the skyline should always cover the full page width
		if ( j >= nodes.length ) {

			return - 1;

		}

		y = Math.max( y, nodes[ j ].y );
		widthLeft -= nodes[ j ].width;
		j ++;

	}

	return y;

}

// Patch the skyline after placing a rect spanning [ x, x + w ] with top edge y.
// The left edge x always aligns to an existing segment boundary, so only the
// right edge can split a segment. Mutates nodes in place.
function addSkylineNode( nodes, x, y, w ) {

	const right = x + w;
	const result = [];
	let inserted = false;

	for ( let i = 0; i < nodes.length; i ++ ) {

		const node = nodes[ i ];
		const nodeRight = node.x + node.width;

		if ( nodeRight <= x ) {

			// entirely left of the new node
			result.push( node );

		} else if ( node.x >= right ) {

			// entirely right of the new node
			if ( ! inserted ) {

				result.push( { x, y, width: w } );
				inserted = true;

			}

			result.push( node );

		} else {

			// overlapped by the new node
			if ( ! inserted ) {

				result.push( { x, y, width: w } );
				inserted = true;

			}

			// keep any right-side remainder at its original height
			if ( nodeRight > right ) {

				result.push( { x: right, y: node.y, width: nodeRight - right } );

			}

		}

	}

	if ( ! inserted ) {

		result.push( { x, y, width: w } );

	}

	// merge adjacent segments of equal height and write back into nodes
	nodes.length = 0;
	for ( let i = 0; i < result.length; i ++ ) {

		const node = result[ i ];
		const last = nodes[ nodes.length - 1 ];
		if ( last && last.y === node.y && last.x + last.width === node.x ) {

			last.width += node.width;

		} else {

			nodes.push( node );

		}

	}

}

// Try to place a w x h rect into a single page's skyline. Returns the chosen
// { x, y } or null if it does not fit.
function skylineInsert( nodes, w, h, pageWidth, pageHeight ) {

	let bestY = Infinity;
	let bestX = 0;
	let bestIndex = - 1;

	for ( let i = 0; i < nodes.length; i ++ ) {

		const y = skylineFit( nodes, i, w, pageWidth );
		if ( y >= 0 && y + h <= pageHeight && y < bestY ) {

			bestY = y;
			bestX = nodes[ i ].x;
			bestIndex = i;

		}

	}

	if ( bestIndex === - 1 ) {

		return null;

	}

	addSkylineNode( nodes, bestX, bestY + h, w );
	return { x: bestX, y: bestY };

}

// Packs a set of textures into one or more atlas pages and exposes both the
// packed texture and a Uint32Array of per-texture info ( atlas bounds + page )
// suitable for upload as a uniform array.
export class AtlasTexture {

	get width() {

		return this.renderTarget.width;

	}

	get height() {

		return this.renderTarget.height;

	}

	get pageCount() {

		return this.renderTarget.depth + this.srgbRenderTarget.depth;

	}

	get texture() {

		return this.renderTarget.texture;

	}

	get srgbTexture() {

		return this.srgbRenderTarget.texture;

	}

	// "name" keeps the function names unique per atlas
	constructor( options = {}, name = '' ) {

		// RenderTarget already defaults to RGBA8, linear filtering, clamp wrapping
		// and no mipmaps, so we only specify the array-target-specific options here.
		const targetOptions = {
			depthBuffer: false,
			depth: 1,
			...options,
		};
		this.renderTarget = new RenderTarget( 1, 1, targetOptions );
		this.texture.isArrayTexture = true;

		// sRGB textures have their own pages so the hardware decodes them before filtering
		this.srgbRenderTarget = new RenderTarget( 1, 1, { ...targetOptions, colorSpace: SRGBColorSpace } );
		this.srgbTexture.isArrayTexture = true;

		// one texel of packed info per texture
		this.textureInfo = new DataTexture( new Uint32Array( 4 ), 1, 1, RGBAIntegerFormat, UnsignedIntType );

		// the functions reading the atlas
		this.textureInfoNode = texture( this.textureInfo );
		this.sampleTexel = sampleTexelFunc(
			this.textureInfoNode,
			texture( this.texture ),
			texture( this.srgbTexture ),
			`sample${ name }Texel`,
		);
		this.getTextureSize = getTextureSizeFunc( this.textureInfoNode, `get${ name }TextureSize` );

		this.hashes = [];
		this.placements = [];
		this.quadMesh = new QuadMesh( new MeshBasicMaterial() );
		this.quadMesh.material.blending = NoBlending;

	}

	setTextures( renderer, textures ) {

		// The order the textures arrive in follows material order, which can change without the
		// set of textures changing. Pack in a uuid-stable order instead, and map the placements
		// back to the caller's indices afterwards.
		const order = textures.map( ( t, i ) => i );
		order.sort( ( a, b ) => textures[ a ].source.uuid < textures[ b ].source.uuid ? - 1 : 1 );
		textures = order.map( i => textures[ i ] );

		// nothing to do if the set of textures is unchanged
		if ( this._hashesMatch( textures ) ) {

			this._buildCallerTextureInfo( order );
			return;

		}

		// full repack of every texture
		const placements = new Map();
		const linearTextures = textures.filter( t => t.colorSpace !== SRGBColorSpace );
		const srgbTextures = textures.filter( t => t.colorSpace === SRGBColorSpace );
		this._updatePages( renderer, this.renderTarget, linearTextures, placements );
		this._updatePages( renderer, this.srgbRenderTarget, srgbTextures, placements );
		this.placements = textures.map( t => placements.get( t ) );

		// rebuild hashes and the texture -> index lookup
		const hashes = new Array( textures.length );
		for ( let i = 0, l = textures.length; i < l; i ++ ) {

			const hash = getTextureHash( textures[ i ] );
			hashes[ i ] = hash;

		}

		this.hashes = hashes;

		this._buildCallerTextureInfo( order );

	}

	// Packs and draws textures into a render target's pages, adding each one's rect to "placements"
	_updatePages( renderer, renderTarget, textures, placements ) {

		// calculate the maximum dimension of the atlas, up to what the device allows
		let maxDim = textures.reduce( ( v, t ) => Math.max( v, t.width, t.height ), 1 );
		maxDim = Math.min( renderer.backend.device.limits.maxTextureDimension2D, maxDim );

		const packed = this._packTextures( textures, maxDim, maxDim );

		// RenderTarget.setSize resets isArrayTexture to "image.depth > 1" so
		// we reset it here.
		renderTarget.setSize( maxDim, maxDim, packed.pageCount );
		renderTarget.texture.isArrayTexture = true;

		this._renderTextures( renderer, renderTarget, textures, packed.placements );
		textures.forEach( ( t, i ) => placements.set( t, packed.placements[ i ] ) );

	}

	// The atlas packs in its own stable order, the shader indexes textureInfo with the order the
	// caller passed the textures in - "order[ i ]" is where the i-th packed texture came from.
	_buildCallerTextureInfo( order ) {

		const placements = new Array( order.length );
		for ( let i = 0, l = order.length; i < l; i ++ ) {

			placements[ order[ i ] ] = this.placements[ i ];

		}

		this._buildTextureInfo( placements );

	}

	dispose() {

		this.renderTarget.dispose();
		this.srgbRenderTarget.dispose();
		this.textureInfo.dispose();
		this.quadMesh.material.dispose();

	}

	_hashesMatch( textures ) {

		const hashes = this.hashes;
		if ( hashes.length !== textures.length ) {

			return false;

		}

		for ( let i = 0, l = textures.length; i < l; i ++ ) {

			if ( hashes[ i ] !== getTextureHash( textures[ i ] ) ) {

				return false;

			}

		}

		return true;

	}

	_packTextures( textures, width, height ) {

		// use each texture's native size, clamped so it can physically fit a page
		// ( anything larger is downsampled into its rect during the blit )
		const items = [];
		for ( let i = 0, l = textures.length; i < l; i ++ ) {

			const texture = textures[ i ];
			items.push( {
				index: i,
				w: Math.min( texture.width, width ),
				h: Math.min( texture.height, height ),
			} );

		}

		// place taller rects first for tighter skyline occupancy
		const order = items.sort( ( a, b ) => b.h - a.h );

		const placements = new Array( textures.length );
		const pages = [];

		for ( let k = 0, l = order.length; k < l; k ++ ) {

			const item = order[ k ];
			let placed = null;
			let page = - 1;

			// try to fit into an existing page
			for ( let p = 0; p < pages.length; p ++ ) {

				placed = skylineInsert( pages[ p ], item.w, item.h, width, height );
				if ( placed ) {

					page = p;
					break;

				}

			}

			// otherwise open a new page
			if ( ! placed ) {

				const skyline = [ { x: 0, y: 0, width: width } ];
				placed = skylineInsert( skyline, item.w, item.h, width, height );
				pages.push( skyline );
				page = pages.length - 1;

			}

			placements[ item.index ] = { x: placed.x, y: placed.y, w: item.w, h: item.h, page };

		}

		return { placements, pageCount: Math.max( pages.length, 1 ) };

	}

	_buildTextureInfo( placements ) {

		// at least one texel so the texture is never empty. A new size needs a new texture
		const width = Math.max( placements.length, 1 );
		if ( this.textureInfo.image.width !== width ) {

			this.textureInfo.dispose();
			this.textureInfo = new DataTexture( new Uint32Array( width * 4 ), width, 1, RGBAIntegerFormat, UnsignedIntType );
			this.textureInfoNode.value = this.textureInfo;

		}

		const info = this.textureInfo;
		const { data } = info.image;
		for ( let i = 0, l = placements.length; i < l; i ++ ) {

			// offsetX and Y in pixels (16 bits + 16 bits)
			// width and height in pixels (16 bit + 16 bits)
			// page + reserved (16 bits)
			// reserved
			const { x, y, w, h, page } = placements[ i ];
			data[ i * 4 + 0 ] = ( x & 0xFFFF ) | ( ( y & 0xFFFF ) << 16 );
			data[ i * 4 + 1 ] = ( w & 0xFFFF ) | ( ( h & 0xFFFF ) << 16 );
			data[ i * 4 + 2 ] = page & 0xFFFF;

		}

		info.needsUpdate = true;

	}

	_renderTextures( renderer, renderTarget, textures, placements ) {

		const { quadMesh } = this;
		const { width, height } = renderTarget;

		// Save previous renderer state
		const prevRenderTarget = renderer.getRenderTarget();
		const prevToneMapping = renderer.toneMapping;
		const prevAutoClear = renderer.autoClear;
		const prevScissorTest = renderer.getScissorTest();
		const prevClearAlpha = renderer.getClearAlpha();
		renderer.getClearColor( _prevClearColor );

		// blit each tile into its sub-rect without clearing the rest of the page
		renderer.toneMapping = NoToneMapping;
		renderer.autoClear = false;
		renderer.setScissorTest( true );
		renderer.setClearColor( 0, 0 );

		// clear the pages
		for ( let i = 0, l = renderTarget.depth; i < l; i ++ ) {

			renderTarget.viewport.set( 0, 0, width, height );
			renderTarget.scissor.set( 0, 0, width, height );
			renderer.setRenderTarget( renderTarget, i );
			renderer.clear();

		}

		for ( let i = 0, l = textures.length; i < l; i ++ ) {

			const { x, y, w, h, page } = placements[ i ];
			const texture = textures[ i ];

			// three.js uses the render target viewport / scissor
			renderTarget.viewport.set( x, y, w, h );
			renderTarget.scissor.set( x, y, w, h );
			renderer.setRenderTarget( renderTarget, page );

			if ( texture.isRenderTargetTexture ) {

				// a render target's content only lives on the GPU, so draw it directly
				const prevAutoUpdate = texture.matrixAutoUpdate;
				const prevChannel = texture.channel;
				_prevMatrix.copy( texture.matrix );
				texture.matrix.identity();
				texture.matrixAutoUpdate = false;
				texture.channel = 0;

				quadMesh.material.map = texture;
				quadMesh.render( renderer );

				texture.matrixAutoUpdate = prevAutoUpdate;
				texture.matrix.copy( _prevMatrix );
				texture.channel = prevChannel;

			} else {

				// Clone the source so we get an independent texture handle
				const clone = texture.clone();
				clone.matrixAutoUpdate = false;
				clone.matrix.identity();
				clone.channel = 0;

				quadMesh.material.map = clone;
				quadMesh.render( renderer );

				clone.dispose();

			}

		}

		// restore the render target's full-size viewport/scissor and the renderer
		renderTarget.viewport.set( 0, 0, width, height );
		renderTarget.scissor.set( 0, 0, width, height );
		quadMesh.material.map = null;
		renderer.setClearColor( _prevClearColor, prevClearAlpha );
		renderer.setScissorTest( prevScissorTest );
		renderer.autoClear = prevAutoClear;
		renderer.setRenderTarget( prevRenderTarget );
		renderer.toneMapping = prevToneMapping;

	}

}
