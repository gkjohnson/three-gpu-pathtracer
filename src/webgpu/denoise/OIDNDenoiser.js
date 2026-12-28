import { EventDispatcher } from 'three/webgpu';
import { UnpackAuxKernel } from '../compute/UnpackAuxKernel.js';
import { createAuxImageTarget } from '../compute/targets.js';
import { DenoisedTexture } from './DenoisedTexture.js';

/** @import { ExternalTexture, StorageArrayTexture, Texture, WebGPURenderer } from 'three/webgpu' */

// the "modelFamily" oidn-webgpu reports for OIDN 3's spatial model
const OIDN_3_SPATIAL = 'oidn-3-viewport-spatial';

/**
 * Fired when a pass started by `update` fails, such as the weights failing to download. No other pass
 * starts until a reset.
 * @event OIDNDenoiser#error
 * @property {Error} error
 */

/**
 * Fired as each tile of a pass finishes, with the fraction of the pass done. OIDN 3 denoises the image
 * in one go, so it only fires at the end.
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

		return this._result.texture;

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

		return this._abortController !== null;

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

		// the running pass, or null
		this._abortController = null;
		this._complete = false;

		// set when a pass started by "update" fails, so the render loop doesn't start another until a reset
		this._failed = false;

		// a promise per model, loaded on first use
		this._unets = { aux: null, color: null };

		// the albedo and normal unpacked from the path tracer's auxiliary target for a pass
		this._unpackAuxKernel = new UnpackAuxKernel().setWorkgroupSize( 8, 8, 1 );
		this._albedoTarget = createAuxImageTarget( 'Denoiser Albedo' );
		this._normalTarget = createAuxImageTarget( 'Denoiser Normal' );

		this._result = new DenoisedTexture();

	}

	/**
	 * @param {WebGPURenderer} renderer
	 */
	init( renderer ) {

		this.renderer = renderer;

	}

	/**
	 * Starts a pass with the auxiliary buffers the path tracer accumulated. Safe to call every frame.
	 *
	 * @param {Texture} target - The path traced result, in linear HDR.
	 * @param {StorageArrayTexture|null} aux - The packed auxiliary buffers, see "auxiliary.wgsl.js".
	 * @returns {Texture|null}
	 */
	update( target, aux = null ) {

		if ( this._failed ) {

			return this.texture;

		}

		const images = { color: target };
		if ( this.useAuxiliaryBuffers ) {

			images.aux = aux;

		}

		// a failure, such as the weights failing to download, is reported once rather than every frame
		this._runPass( images ).catch( error => {

			this._failed = true;
			this.dispatchEvent( { type: 'error', error } );

		} );

		return this.texture;

	}

	/**
	 * Runs a pass unless one is already running or finished. The optional albedo and normal
	 * buffers guide the filter and select the guided model. The albedo is in [0,1], and the normals
	 * are in [0,1] for OIDN 2, where a flat normal is (0.5, 0.5, 1), or [-1,1] for OIDN 3.
	 *
	 * @param {Texture} color - The path traced result, in linear HDR.
	 * @param {Texture|null} albedo
	 * @param {Texture|null} normal
	 */
	async denoise( color, albedo = null, normal = null ) {

		await this._runPass( { color, albedo, normal } );

	}

	/**
	 * Drops any running pass and the last result. Call it whenever the image changes, such as when
	 * the camera moves.
	 */
	reset() {

		this._abortController?.abort();
		this._abortController = null;
		this._complete = false;
		this._failed = false;

		this._result.clear();
		this._disposeAuxImages();

	}

	dispose() {

		this.reset();
		this._result.dispose();
		this._unpackAuxKernel.dispose();

		// the networks hold the weights on the GPU, and a load may still be in flight
		for ( const key in this._unets ) {

			this._unets[ key ]?.then( unet => unet.dispose() );
			this._unets[ key ] = null;

		}

	}

	// Runs a pass from start to finish, guided by either an "albedo" and "normal" or the path tracer's
	// packed "aux" target
	async _runPass( { color, albedo = null, normal = null, aux = null } ) {

		if ( this.running || this.complete ) {

			return;

		}

		const abortController = new AbortController();
		const { signal } = abortController;
		this._abortController = abortController;

		try {

			const isGuided = Boolean( aux || ( albedo && normal ) );
			const unet = await this._loadUNet( isGuided );
			signal.throwIfAborted();

			if ( aux ) {

				this._unpackAux( aux, unet );
				albedo = this._albedoTarget;
				normal = this._normalTarget;

			}

			const inputs = { color: this._getInput( color ) };
			if ( isGuided ) {

				inputs.albedo = this._getInput( albedo );
				inputs.normal = this._getInput( normal );

			}

			await this._denoiseInputs( unet, inputs, signal );
			this._complete = true;

		} catch ( error ) {

			// a reset isn't a failure
			if ( ! signal.aborted ) {

				throw error;

			}

		} finally {

			// a reset has already cleaned up, and another pass may be running since
			if ( ! signal.aborted ) {

				this._abortController = null;
				this._disposeAuxImages();

			}

		}

	}

	// loads each model once, with concurrent calls sharing the same promise
	_loadUNet( isGuided ) {

		const key = isGuided ? 'aux' : 'color';
		if ( ! this._unets[ key ] ) {

			this._unets[ key ] = ( async () => {

				const { device } = this.renderer.backend;
				const url = isGuided ? this.auxWeightsUrl : this.colorWeightsUrl;
				if ( ! url ) {

					throw new Error( `OIDNDenoiser: no ${ key }WeightsUrl was provided.` );

				}

				return this.loadDenoiser( url, { device, hdr: true } );

			} )();

		}

		return this._unets[ key ];

	}

	// Unpacks the path tracer's auxiliary target into albedo and normal textures, since oidn-webgpu
	// reads every input as the same kind as the color texture
	_unpackAux( aux, unet ) {

		const { renderer, _unpackAuxKernel, _albedoTarget, _normalTarget } = this;
		const { width, height } = aux.image;

		_albedoTarget.setSize( width, height );
		_normalTarget.setSize( width, height );

		// OIDN 3 takes normals in [-1,1], and OIDN 2 in [0,1]
		const isOIDN3 = unet.getRuntimeInfo().modelFamily === OIDN_3_SPATIAL;

		_unpackAuxKernel.auxTarget = aux;
		_unpackAuxKernel.albedoTarget = _albedoTarget;
		_unpackAuxKernel.normalTarget = _normalTarget;
		_unpackAuxKernel.signedNormals = isOIDN3 ? 1 : 0;
		renderer.compute( _unpackAuxKernel.kernel, _unpackAuxKernel.getDispatchSize( width, height ) );

	}

	// the unpacked images only live for a pass
	_disposeAuxImages() {

		this._albedoTarget.dispose();
		this._normalTarget.dispose();

	}

	// describes a three.js texture for oidn-webgpu
	_getInput( texture ) {

		// three only creates the WebGPU texture once it has been initialized
		const { renderer } = this;
		renderer.initTexture( texture );

		// half floats halve the memory OIDN 3 uses, and OIDN 2 ignores the format
		return {
			data: renderer.backend.get( texture ).texture,
			width: texture.width,
			height: texture.height,
			format: 'float16',
		};

	}

	// Runs the network and shows its output, either tile by tile or faded in at the end
	// TODO: denoise the alpha with OIDN 2, as OIDN 3 does. oidn-webgpu's "denoiseAlpha" runs as a
	// second pass, but its "_updatePasses" doesn't rebuild its shaders when the option changes
	async _denoiseInputs( unet, inputs, signal ) {

		const { fadeDuration } = this;
		const { device } = this.renderer.backend;
		const color = inputs.color.data;

		const { output } = await unet.denoise( inputs, {
			signal,

			// pace the tiles to display frames so the path tracer keeps rendering between them
			scheduling: 'animation-frame',

			progress: ( { output, index, count } ) => {

				// the tiles that aren't done yet hold the noisy color
				if ( fadeDuration === 0 ) {

					this._result.write( device, color, output, 1 );

				}

				this.dispatchEvent( { type: 'progress', progress: ( index + 1 ) / count } );

			},
		} );

		if ( fadeDuration > 0 ) {

			await this._fadeIn( color, output, fadeDuration, signal );

		}

	}

	// fades from the noisy color to the denoised output
	async _fadeIn( color, output, duration, signal ) {

		const { device } = this.renderer.backend;
		const startTime = performance.now();
		let fade = 0;
		while ( fade < 1 ) {

			await new Promise( resolve => requestAnimationFrame( resolve ) );
			signal.throwIfAborted();

			fade = Math.min( ( performance.now() - startTime ) / duration, 1 );
			this._result.write( device, color, output, fade );

		}

	}

}
