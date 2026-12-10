import { EventDispatcher, ExternalTexture } from 'three/webgpu';
import { UnpackAuxKernel } from '../compute/UnpackAuxKernel.js';
import { createAuxImageTarget } from '../compute/targets.js';

/** @import { StorageArrayTexture, Texture, WebGPURenderer } from 'three/webgpu' */
/** @import { DynamicTileSetting } from 'oidn-webgpu' */

/**
 * Fired when a pass started by `update` fails, such as the weights failing to download. No other pass
 * starts until a reset.
 * @event OIDNDenoiser#error
 * @property {Error} error
 */

/**
 * Fired as each tile of a pass finishes, with the fraction of the pass done.
 * @event OIDNDenoiser#progress
 * @property {number} progress
 */

/**
 * Runs Open Image Denoise over a path traced image. Pass one to
 * "WebGPUPathTracer.setDenoiser", or drive it directly with "denoise".
 *
 * "initUNetFromURL" and the weights are passed in rather than imported so neither the library
 * nor the network files become a dependency.
 *
 * ```js
 * import { initUNetFromURL } from 'oidn-webgpu';
 * pathTracer.setDenoiser( new OIDNDenoiser( { initUNetFromURL, auxWeightsUrl } ) );
 * ```
 *
 * Weights come from the oidn-weights repository, where the "_small" and "_large" variants trade
 * quality against download size and per tile cost. The "calb_cnrm" models are trained on noise
 * free guides. Pass the "rt_alb" and "rt_nrm" weights as "albedoWeightsUrl" and "normalWeightsUrl"
 * along with one and the albedo and normal buffers are denoised before they guide the filter.
 */
export class OIDNDenoiser extends EventDispatcher {

	/**
	 * The denoised result, or null until the first tile has been produced.
	 *
	 * @type {ExternalTexture|null}
	 */
	get texture() {

		return this._texture;

	}

	/**
	 * Whether a pass has finished. Stays true until reset.
	 *
	 * @type {boolean}
	 */
	get complete() {

		return this._complete;

	}

	/**
	 * Whether a pass is running. The work is spread over several frames.
	 *
	 * @type {boolean}
	 */
	get running() {

		return this._running;

	}

	/**
	 * Every field below can also be assigned after construction.
	 *
	 * @param {Object} options
	 * @param {Function} options.initUNetFromURL
	 * @param {string} options.auxWeightsUrl - Weights for the guided model.
	 * @param {string} [options.colorWeightsUrl] - Weights for the color only model, needed only
	 * when `useAuxiliaryBuffers` is `false`.
	 * @param {string} [options.albedoWeightsUrl] - Weights that denoise the albedo buffer before it
	 * guides the filter ("rt_alb"). Set it with `normalWeightsUrl` when `auxWeightsUrl` is a model
	 * trained on noise free guides ("calb_cnrm").
	 * @param {string} [options.normalWeightsUrl] - Weights that denoise the normal buffer before it
	 * guides the filter ("rt_nrm").
	 * @param {boolean} [options.useAuxiliaryBuffers]
	 * @param {number|null} [options.maxTileSize]
	 * @param {DynamicTileSetting|null} [options.dynamicTile] - `false` pins every tile to
	 * `maxTileSize`. An object tunes the adaptive sizing.
	 */
	constructor( options = {} ) {

		super();

		const {
			initUNetFromURL,
			auxWeightsUrl,
			colorWeightsUrl,
			albedoWeightsUrl,
			normalWeightsUrl,
			useAuxiliaryBuffers = true,
			maxTileSize = null,
			dynamicTile = null,
		} = options;

		if ( ! initUNetFromURL ) {

			throw new Error( 'OIDNDenoiser: "initUNetFromURL" from "oidn-webgpu" must be provided.' );

		}

		this.initUNetFromURL = initUNetFromURL;
		this.auxWeightsUrl = auxWeightsUrl;
		this.colorWeightsUrl = colorWeightsUrl;

		// with both set, the albedo and normal buffers are denoised before they guide the filter
		this.albedoWeightsUrl = albedoWeightsUrl;
		this.normalWeightsUrl = normalWeightsUrl;

		// `false` falls back to the color only model, which is blurrier but needs no auxiliary buffers
		this.useAuxiliaryBuffers = useAuxiliaryBuffers;

		// tiling, passed through to oidn-webgpu. Null keeps its defaults
		this.maxTileSize = maxTileSize;
		this.dynamicTile = dynamicTile;

		this.renderer = null;

		this._texture = null;
		this._running = false;
		this._complete = false;
		this._abort = null;
		this._requestId = 0;

		// set when a pass started by "update" fails, so the render loop doesn't start another until a reset
		this._failed = false;
		this._unets = { aux: null, color: null, albedo: null, normal: null };

		this._pipelines = null;
		this._rawTexture = null;

		// the textures of the denoised guides, which only live for a pass
		this._guideTextures = [];

		// the albedo and normal unpacked from the path tracer's auxiliary target for a pass
		this._unpackAuxKernel = new UnpackAuxKernel().setWorkgroupSize( 8, 8, 1 );
		this._albedoTarget = createAuxImageTarget( 'Denoiser Albedo' );
		this._normalTarget = createAuxImageTarget( 'Denoiser Normal' );

	}

	/**
	 * @param {WebGPURenderer} renderer
	 */
	init( renderer ) {

		this.renderer = renderer;

	}

	/**
	 * Unpacks the auxiliary buffers the path tracer accumulated and starts a pass. Safe to call
	 * every frame.
	 *
	 * @param {Texture} target - The path traced result, in linear HDR.
	 * @param {StorageArrayTexture|null} aux - The packed auxiliary buffers, see "auxiliary.wgsl.js".
	 * @returns {Texture|null}
	 */
	update( target, aux = null ) {

		if ( this._complete || this._running || this._failed ) {

			return this._texture;

		}

		// TODO: denoise the alpha for transparent backgrounds. oidn-webgpu's "denoiseAlpha" runs as a
		// second pass, but its "_updatePasses" doesn't rebuild its shaders when the option changes
		let albedo = null;
		let normal = null;
		if ( this.useAuxiliaryBuffers && aux ) {

			this._unpackAux( aux );
			albedo = this._albedoTarget;
			normal = this._normalTarget;

		}

		// a failure, such as the weights failing to download, is reported once rather than every frame
		this.denoise( target, albedo, normal ).catch( error => {

			this._failed = true;
			this.dispatchEvent( { type: 'error', error } );

		} );

		return this._texture;

	}

	/**
	 * Runs a pass unless one is already running or finished. The optional albedo and normal
	 * buffers guide the filter and select the guided model. Both hold [0,1] values, with normals
	 * mapped so a flat normal is (0.5, 0.5, 1).
	 *
	 * @param {Texture} color - The path traced result, in linear HDR.
	 * @param {Texture|null} albedo
	 * @param {Texture|null} normal
	 */
	async denoise( color, albedo = null, normal = null ) {

		if ( this._complete || this._running ) {

			return;

		}

		this._running = true;

		const useAux = Boolean( albedo && normal );
		const prefilterGuides = useAux && Boolean( this.albedoWeightsUrl && this.normalWeightsUrl );
		const requestId = ++ this._requestId;

		let unet, albedoUNet, normalUNet;
		try {

			unet = await this._initUNet( useAux ? 'aux' : 'color' );
			if ( prefilterGuides ) {

				albedoUNet = await this._initUNet( 'albedo' );
				normalUNet = await this._initUNet( 'normal' );

			}

		} catch ( error ) {

			// leaving "running" set would stall every later pass
			this._running = false;
			throw error;

		}

		// bail if a reset or a newer call took over while the weights downloaded
		if ( requestId !== this._requestId || ! this._running ) {

			return;

		}

		// three only holds a WebGPU texture for a three texture once it has been initialized
		const { renderer } = this;
		const backend = renderer.backend;
		renderer.initTexture( color );

		const { width, height } = color;
		const inputs = {
			color: { data: backend.get( color ).texture, width, height },

			// pace the tiles to display frames so the path tracer keeps rendering between them
			scheduling: 'animation-frame',

			// the output is seeded with the raw color, so copying per tile shows a progressive wipe
			progress: ( output, tileData, tile, tileIndex, tileCount ) => {

				this._copyOutputToTexture( output, width, height );
				this.dispatchEvent( { type: 'progress', progress: ( tileIndex + 1 ) / tileCount } );

			},
			done: output => {

				this._running = false;
				this._complete = true;
				this._abort = null;
				this._disposeAuxImages();

			},
		};

		// the guided model needs both buffers, and the color only model must not be given them
		if ( useAux ) {

			renderer.initTexture( albedo );
			renderer.initTexture( normal );

			let albedoTexture = backend.get( albedo ).texture;
			let normalTexture = backend.get( normal ).texture;
			if ( prefilterGuides ) {

				albedoTexture = await this._prefilterGuide( albedoUNet, albedoTexture, width, height, true );
				normalTexture = await this._prefilterGuide( normalUNet, normalTexture, width, height, false );

			}

			inputs.albedo = { data: albedoTexture, width, height };
			inputs.normal = { data: normalTexture, width, height };

		}

		this._abort = unet.tileExecute( inputs );

	}

	/**
	 * Drops any running pass and the last result. Call it whenever the image changes, such as when
	 * the camera moves.
	 */
	reset() {

		this._abort?.();
		this._abort = null;

		this._texture?.dispose();
		this._texture = null;

		this._rawTexture?.destroy();
		this._rawTexture = null;

		this._disposeAuxImages();

		this._running = false;
		this._complete = false;
		this._failed = false;

	}

	dispose() {

		this.reset();
		this._unpackAuxKernel.dispose();

		// the networks hold the weights on the GPU, and a load may still be in flight
		for ( const key in this._unets ) {

			this._unets[ key ]?.then( unet => unet.dispose() );
			this._unets[ key ] = null;

		}

	}

	// Unpacks the path tracer's auxiliary target into albedo and normal textures, since oidn-webgpu
	// reads every input as the same kind as the color texture
	_unpackAux( aux ) {

		const { renderer, _unpackAuxKernel, _albedoTarget, _normalTarget } = this;
		const { width, height } = aux.image;

		_albedoTarget.setSize( width, height );
		_normalTarget.setSize( width, height );

		_unpackAuxKernel.auxTarget = aux;
		_unpackAuxKernel.albedoTarget = _albedoTarget;
		_unpackAuxKernel.normalTarget = _normalTarget;
		renderer.compute( _unpackAuxKernel.kernel, _unpackAuxKernel.getDispatchSize( width, height ) );

	}

	// the unpacked images only live for a pass
	_disposeAuxImages() {

		this._albedoTarget.dispose();
		this._normalTarget.dispose();

		this._guideTextures.forEach( texture => texture.destroy() );
		this._guideTextures.length = 0;

	}

	// Denoises the albedo or normal image with its own network and returns the result as a texture.
	// The albedo network works on sRGB encoded color
	async _prefilterGuide( unet, source, width, height, isAlbedo ) {

		const pipelines = this._getPipelines();
		let input = source;
		if ( isAlbedo ) {

			input = this._createGuideTexture( width, height );
			this._runPipeline( pipelines.encodeAlbedo, source.createView(), input, width, height );

		}

		// the output buffer belongs to the network, so it's copied out before anything else runs
		const result = this._createGuideTexture( width, height );
		await new Promise( ( resolve, reject ) => {

			this._abort = unet.tileExecute( {
				color: { data: input, width, height },
				scheduling: 'animation-frame',
				done: output => {

					const pipeline = isAlbedo ? pipelines.decodeAlbedo : pipelines.copy;
					this._runPipeline( pipeline, { buffer: output.data }, result, width, height );
					resolve();

				},
				error: reject,
			} );

		} );

		return result;

	}

	_createGuideTexture( width, height ) {

		const texture = this.renderer.backend.device.createTexture( {
			size: [ width, height ],
			format: 'rgba16float',
			usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
		} );

		this._guideTextures.push( texture );
		return texture;

	}

	// The compute pipelines that write oidn-webgpu's packed buffers, or a texture, into a texture, with
	// the color passed through "transfer". Compute passes since copyBufferToTexture requires 256
	// byte row alignment
	_getPipelines() {

		if ( ! this._pipelines ) {

			const device = this.renderer.backend.device;
			const createPipeline = ( fromBuffer, transfer ) => {

				const module = device.createShaderModule( {
					code: /* wgsl */`
						@group( 0 ) @binding( 0 ) ${ fromBuffer ? 'var<storage, read> src : array<vec4f>' : 'var src : texture_2d<f32>' };
						@group( 0 ) @binding( 1 ) var dst : texture_storage_2d<rgba16float, write>;

						fn linearToSRGB( value : vec3f ) -> vec3f {

							let v = clamp( value, vec3f( 0.0 ), vec3f( 1.0 ) );
							return select( 1.055 * pow( v, vec3f( 1.0 / 2.4 ) ) - 0.055, 12.92 * v, v <= vec3f( 0.0031308 ) );

						}

						fn sRGBToLinear( value : vec3f ) -> vec3f {

							let v = clamp( value, vec3f( 0.0 ), vec3f( 1.0 ) );
							return select( pow( ( v + 0.055 ) / 1.055, vec3f( 2.4 ) ), v / 12.92, v <= vec3f( 0.04045 ) );

						}

						@compute @workgroup_size( 8, 8 )
						fn main( @builtin( global_invocation_id ) gid : vec3u ) {

							let dims = textureDimensions( dst );
							if ( gid.x >= dims.x || gid.y >= dims.y ) {

								return;

							}

							let value = ${ fromBuffer ? 'src[ gid.y * dims.x + gid.x ]' : 'textureLoad( src, gid.xy, 0 )' };
							textureStore( dst, gid.xy, vec4f( ${ transfer }( value.rgb ), value.a ) );

						}
					`,
				} );

				return device.createComputePipeline( {
					layout: 'auto',
					compute: { module, entryPoint: 'main' },
				} );

			};

			this._pipelines = {
				copy: createPipeline( true, '' ),
				encodeAlbedo: createPipeline( false, 'linearToSRGB' ),
				decodeAlbedo: createPipeline( true, 'sRGBToLinear' ),
			};

		}

		return this._pipelines;

	}

	// runs one of the pipelines from a texture view or buffer binding into the "target" texture
	_runPipeline( pipeline, source, target, width, height ) {

		const device = this.renderer.backend.device;
		const bindGroup = device.createBindGroup( {
			layout: pipeline.getBindGroupLayout( 0 ),
			entries: [
				{ binding: 0, resource: source },
				{ binding: 1, resource: target.createView() },
			],
		} );

		const encoder = device.createCommandEncoder();
		const pass = encoder.beginComputePass();
		pass.setPipeline( pipeline );
		pass.setBindGroup( 0, bindGroup );
		pass.dispatchWorkgroups( Math.ceil( width / 8 ), Math.ceil( height / 8 ) );
		pass.end();
		device.queue.submit( [ encoder.finish() ] );

	}

	// loads each model once, with concurrent calls sharing the same promise. "key" is "aux" for the
	// guided model, "color" for the color only one and "albedo" or "normal" for a guide's own
	_initUNet( key ) {

		if ( ! this._unets[ key ] ) {

			this._unets[ key ] = ( async () => {

				const device = this.renderer.backend.device;
				const url = this[ `${ key }WeightsUrl` ];

				if ( ! url ) {

					throw new Error( `OIDNDenoiser: no ${ key }WeightsUrl was provided.` );

				}

				// the guides' networks take one image in [0,1]
				const aux = key === 'aux';
				const options = { aux, hdr: aux || key === 'color' };
				if ( this.maxTileSize !== null ) options.maxTileSize = this.maxTileSize;
				if ( this.dynamicTile !== null ) options.dynamicTile = this.dynamicTile;

				return this.initUNetFromURL( url, { device }, options );

			} )();

		}

		return this._unets[ key ];

	}

	// Copies the denoiser's packed output buffer into a sampleable texture.
	// TODO: remove the copy once oidn-webgpu can write into a caller-provided storage texture.
	_copyOutputToTexture( output, width, height ) {

		const device = this.renderer.backend.device;

		if ( ! this._rawTexture || this._rawTexture.width !== width || this._rawTexture.height !== height ) {

			this._rawTexture?.destroy();
			this._rawTexture = device.createTexture( {
				size: [ width, height ],
				format: 'rgba16float',
				usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
			} );

			// ExternalTexture lets three sample a gpu texture it did not create. It has no image
			// behind it, so its size is set explicitly or "texture.width" reports zero.
			this._texture?.dispose();
			this._texture = new ExternalTexture( this._rawTexture );
			this._texture.image = { width, height };

		}

		this._runPipeline( this._getPipelines().copy, { buffer: output.data }, this._rawTexture, width, height );

	}

}
