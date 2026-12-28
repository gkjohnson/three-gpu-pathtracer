import { EventDispatcher, ExternalTexture } from 'three/webgpu';
import { UnpackAuxKernel } from '../compute/UnpackAuxKernel.js';
import { SignNormalsKernel } from '../compute/SignNormalsKernel.js';
import { createAuxImageTarget } from '../compute/targets.js';

/** @import { StorageArrayTexture, Texture, WebGPURenderer } from 'three/webgpu' */

// the "modelFamily" oidn-webgpu reports for OIDN 3's spatial model
const SPATIAL_MODEL_FAMILY = 'oidn-3-viewport-spatial';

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
 * "loadDenoiser" and the weights are passed in rather than imported so neither the library
 * nor the network files become a dependency.
 *
 * ```js
 * import { loadDenoiser } from 'oidn-webgpu';
 * pathTracer.setDenoiser( new OIDNDenoiser( { loadDenoiser, auxWeightsUrl } ) );
 * ```
 *
 * Weights come from the oidn-weights repository, where the "_small" and "_large" variants trade
 * quality against download size and per tile cost. OIDN 3's spatial model,
 * "rtvsd_col_alb_nrm_i8.tza", also works as "auxWeightsUrl" and needs "oidn-webgpu" 0.8.
 */
export class OIDNDenoiser extends EventDispatcher {

	/**
	 * The denoised result, or null until it starts to show.
	 *
	 * @type {ExternalTexture|null}
	 */
	get texture() {

		return this._texture;

	}

	/**
	 * Whether a pass has finished and faded in. Stays true until reset.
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
	 * @param {Function} options.loadDenoiser
	 * @param {string} options.auxWeightsUrl - Weights for the guided model.
	 * @param {string} [options.colorWeightsUrl] - Weights for the color only model, needed only
	 * when `useAuxiliaryBuffers` is `false`.
	 * @param {boolean} [options.useAuxiliaryBuffers]
	 * @param {number} [options.fadeDuration] - Milliseconds the result takes to fade in once it's finished, or 0 to
	 * show each tile as it's denoised.
	 */
	constructor( options = {} ) {

		super();

		const {
			auxWeightsUrl,
			colorWeightsUrl,
			useAuxiliaryBuffers = true,
			fadeDuration = 250,
		} = options;

		let { loadDenoiser } = options;
		if ( options.initUNetFromURL ) {

			console.warn( 'OIDNDenoiser: "initUNetFromURL" has been deprecated. Pass "loadDenoiser" from "oidn-webgpu" instead.' );
			loadDenoiser = loadDenoiser || options.initUNetFromURL;

		}

		if ( 'maxTileSize' in options || 'dynamicTile' in options ) {

			console.warn( 'OIDNDenoiser: "maxTileSize" and "dynamicTile" have been removed. "oidn-webgpu" now sizes its own tiles.' );

		}

		if ( ! loadDenoiser ) {

			throw new Error( 'OIDNDenoiser: "loadDenoiser" from "oidn-webgpu" must be provided.' );

		}

		this.loadDenoiser = loadDenoiser;
		this.auxWeightsUrl = auxWeightsUrl;
		this.colorWeightsUrl = colorWeightsUrl;

		// `false` falls back to the color only model, which is blurrier but needs no auxiliary buffers
		this.useAuxiliaryBuffers = useAuxiliaryBuffers;

		this.fadeDuration = fadeDuration;

		this.renderer = null;

		this._texture = null;
		this._running = false;
		this._complete = false;
		this._abortController = null;
		this._requestId = 0;

		// set when a pass started by "update" fails, so the render loop doesn't start another until a reset
		this._failed = false;
		this._unets = { aux: null, color: null };

		this._resultPipeline = null;
		this._fadeBuffer = null;
		this._rawTexture = null;

		// the albedo and normal unpacked from the path tracer's auxiliary target for a pass
		this._unpackAuxKernel = new UnpackAuxKernel().setWorkgroupSize( 8, 8, 1 );
		this._albedoTarget = createAuxImageTarget( 'Denoiser Albedo' );
		this._normalTarget = createAuxImageTarget( 'Denoiser Normal' );

		// the signed normals and the output buffer OIDN 3 needs
		this._signNormalsKernel = new SignNormalsKernel().setWorkgroupSize( 8, 8, 1 );
		this._signedNormalTarget = createAuxImageTarget( 'Denoiser Signed Normal' );
		this._outputBuffer = null;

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
		const requestId = ++ this._requestId;

		let unet;
		try {

			unet = await this._initUNet( useAux );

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
		};

		const isSpatial = unet.getRuntimeInfo().modelFamily === SPATIAL_MODEL_FAMILY;

		// the guided model needs both buffers, and the color only model must not be given them
		if ( useAux ) {

			if ( isSpatial ) {

				normal = this._signNormals( normal );

			}

			renderer.initTexture( albedo );
			renderer.initTexture( normal );
			inputs.albedo = { data: backend.get( albedo ).texture, width, height };
			inputs.normal = { data: backend.get( normal ).texture, width, height };

		}

		const abortController = new AbortController();
		this._abortController = abortController;

		const { fadeDuration } = this;
		const { signal } = abortController;

		try {

			const { output } = await unet.denoise( inputs, {
				signal,

				// OIDN 3 writes half floats unless it's given a buffer, and OIDN 2 doesn't take one
				output: isSpatial ? this._getOutput( width, height ) : undefined,

				// pace the parts to display frames so the path tracer keeps rendering between them
				scheduling: 'animation-frame',

				progress: ( { output, index, count } ) => {

					// the output is seeded with the raw color, so copying per part shows a progressive wipe
					if ( fadeDuration === 0 ) {

						this._updateTexture( inputs.color, output, 1 );

					}

					this.dispatchEvent( { type: 'progress', progress: ( index + 1 ) / count } );

				},
			} );

			// OIDN 3 doesn't report its parts
			if ( isSpatial ) {

				this.dispatchEvent( { type: 'progress', progress: 1 } );

			}

			if ( fadeDuration > 0 ) {

				await this._fadeIn( inputs.color, output, fadeDuration, signal );

			} else {

				this._updateTexture( inputs.color, output, 1 );

			}

		} catch ( error ) {

			// a reset aborts the pass and has already cleared the state
			if ( abortController.signal.aborted ) {

				return;

			}

			this._running = false;
			this._abortController = null;
			throw error;

		}

		this._running = false;
		this._complete = true;
		this._abortController = null;
		this._disposeAuxImages();

	}

	/**
	 * Drops any running pass and the last result. Call it whenever the image changes, such as when
	 * the camera moves.
	 */
	reset() {

		this._abortController?.abort();
		this._abortController = null;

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
		this._signNormalsKernel.dispose();
		this._outputBuffer?.destroy();
		this._outputBuffer = null;
		this._fadeBuffer?.destroy();
		this._fadeBuffer = null;
		this._resultPipeline = null;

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

	// maps normals from [0,1] to the [-1,1] OIDN 3 takes
	_signNormals( normal ) {

		const { renderer, _signNormalsKernel, _signedNormalTarget } = this;
		const { width, height } = normal;

		_signedNormalTarget.setSize( width, height );
		_signNormalsKernel.normalTexture = normal;
		_signNormalsKernel.signedTarget = _signedNormalTarget;
		renderer.compute( _signNormalsKernel.kernel, _signNormalsKernel.getDispatchSize( width, height ) );
		return _signedNormalTarget;

	}

	// the unpacked images only live for a pass
	_disposeAuxImages() {

		this._albedoTarget.dispose();
		this._normalTarget.dispose();
		this._signedNormalTarget.dispose();

	}

	// returns a float32 image for OIDN 3 to write to, reusing its buffer while the size stays the same
	_getOutput( width, height ) {

		const size = width * height * 4 * Float32Array.BYTES_PER_ELEMENT;
		if ( this._outputBuffer?.size !== size ) {

			this._outputBuffer?.destroy();
			this._outputBuffer = this.renderer.backend.device.createBuffer( { size, usage: GPUBufferUsage.STORAGE } );

		}

		return { data: this._outputBuffer, width, height, channels: 4, format: 'float32' };

	}

	// loads each model once, with concurrent calls sharing the same promise
	_initUNet( aux ) {

		const key = aux ? 'aux' : 'color';
		if ( ! this._unets[ key ] ) {

			this._unets[ key ] = ( async () => {

				const device = this.renderer.backend.device;
				const url = aux ? this.auxWeightsUrl : this.colorWeightsUrl;

				if ( ! url ) {

					throw new Error( `OIDNDenoiser: no ${ aux ? 'auxWeightsUrl' : 'colorWeightsUrl' } was provided.` );

				}

				return this.loadDenoiser( url, { device, hdr: true } );

			} )();

		}

		return this._unets[ key ];

	}

	// fades the texture from the raw color to the denoised output
	async _fadeIn( color, output, duration, signal ) {

		const startTime = performance.now();
		let fade = 0;
		while ( fade < 1 ) {

			await new Promise( resolve => requestAnimationFrame( resolve ) );
			signal.throwIfAborted();

			fade = Math.min( ( performance.now() - startTime ) / duration, 1 );
			this._updateTexture( color, output, fade );

		}

	}

	// Mixes the raw color and the denoiser's packed output buffer into a sampleable texture, using a
	// compute pass since copyBufferToTexture requires 256 byte row alignment.
	// TODO: remove the copy once oidn-webgpu can write into a caller-provided storage texture.
	_updateTexture( color, output, fade ) {

		const { width, height } = output;
		const device = this.renderer.backend.device;

		if ( ! this._resultPipeline ) {

			const module = device.createShaderModule( {
				code: /* wgsl */`
					@group( 0 ) @binding( 0 ) var<storage, read> src : array<vec4f>;
					@group( 0 ) @binding( 1 ) var dst : texture_storage_2d<rgba16float, write>;
					@group( 0 ) @binding( 2 ) var color : texture_2d<f32>;
					@group( 0 ) @binding( 3 ) var<uniform> fade : f32;

					@compute @workgroup_size( 8, 8 )
					fn main( @builtin( global_invocation_id ) gid : vec3u ) {

						let dims = textureDimensions( dst );
						if ( gid.x >= dims.x || gid.y >= dims.y ) {

							return;

						}

						let raw = textureLoad( color, gid.xy, 0 );
						let denoised = src[ gid.y * dims.x + gid.x ];
						textureStore( dst, gid.xy, mix( raw, denoised, fade ) );

					}
				`,
			} );

			this._resultPipeline = device.createComputePipeline( {
				layout: 'auto',
				compute: { module, entryPoint: 'main' },
			} );

			this._fadeBuffer = device.createBuffer( {
				size: 4,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
			} );

		}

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

		device.queue.writeBuffer( this._fadeBuffer, 0, new Float32Array( [ fade ] ) );

		const bindGroup = device.createBindGroup( {
			layout: this._resultPipeline.getBindGroupLayout( 0 ),
			entries: [
				{ binding: 0, resource: { buffer: output.data } },
				{ binding: 1, resource: this._rawTexture.createView() },
				{ binding: 2, resource: color.data.createView() },
				{ binding: 3, resource: { buffer: this._fadeBuffer } },
			],
		} );

		const encoder = device.createCommandEncoder();
		const pass = encoder.beginComputePass();
		pass.setPipeline( this._resultPipeline );
		pass.setBindGroup( 0, bindGroup );
		pass.dispatchWorkgroups( Math.ceil( width / 8 ), Math.ceil( height / 8 ) );
		pass.end();
		device.queue.submit( [ encoder.finish() ] );

	}

}
