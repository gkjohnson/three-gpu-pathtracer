/** @import { Object3D, Scene, Texture, WebGPURenderer } from 'three/webgpu' */
/** @import { UVMapCamera } from './UVMapCamera.js' */
import { HalfFloatType, RenderTarget } from 'three/webgpu';
import { GutterFillGenerator } from 'three/examples/jsm/utils/GutterFillGenerator.js';
import { SeamStitchGenerator } from 'three/examples/jsm/utils/SeamStitchGenerator.js';
import { WebGPUPathTracer } from '../WebGPUPathTracer.js';

/**
 * Path tracer that bakes a map for a set of unwrapped meshes.
 */
export class MapBaker extends WebGPUPathTracer {

	/**
	 * The map, which stays the same object as it bakes.
	 * @type {Texture}
	 */
	get texture() {

		return this._mapTarget.texture;

	}

	get complete() {

		return super.complete && this._isMapFinished;

	}

	/**
	 * @param {WebGPURenderer} renderer
	 * @param {UVMapCamera} mapCamera
	 */
	constructor( renderer, mapCamera ) {

		super( renderer );
		this.synchronizeRenderSize = false;
		this.renderToCanvas = false;
		this.minSamples = 0;
		this.fadeDuration = 0;
		this.maxSamples = 64;
		this.setSize( 1024, 1024 );

		/**
		 * The uv set to bake with, 1 for "uv1". Set it before `setScene`.
		 * @type {number}
		 */
		this.channel = 1;

		this._mapCamera = mapCamera;
		this._isMapFinished = false;
		this._gutterFill = new GutterFillGenerator( renderer );
		this._seamStitch = new SeamStitchGenerator( renderer );
		this._mapTarget = new RenderTarget( 1, 1, { type: HalfFloatType, depthBuffer: false } );

		// created by the generators
		this._filledTarget = null;
		this._stitchedTarget = null;

	}

	/**
	 * @param {Scene} scene
	 * @param {Object3D} root - The meshes to bake, which don't have to be in the scene.
	 */
	async setScene( scene, root ) {

		const { channel, texture, _mapCamera, _seamStitch } = this;
		const uvName = channel === 0 ? 'uv' : `uv${ channel }`;
		root.traverse( ( { isMesh, geometry, name } ) => {

			if ( isMesh && ! geometry.hasAttribute( uvName ) ) {

				throw new Error( `MapBaker: Mesh "${ name }" has no "${ uvName }" attribute.` );

			}

		} );

		texture.channel = channel;
		_seamStitch.channel = channel;
		_seamStitch.setGeometry( root );
		_mapCamera.channel = channel;
		_mapCamera.root = root;
		await super.setScene( scene, _mapCamera );

	}

	renderSample() {

		super.renderSample();
		if ( ! super.complete ) {

			this.renderTo( this._mapTarget );
			this._isMapFinished = false;

		} else if ( ! this._isMapFinished ) {

			// the denoiser can finish between calls, so "complete" waits for this
			this._finishMap();
			this._isMapFinished = true;

		}

	}

	dispose() {

		this.setDenoiser( null );
		super.dispose();
		this._mapCamera.dispose();
		this._gutterFill.dispose();
		this._seamStitch.dispose();
		this._mapTarget.dispose();
		this._filledTarget?.dispose();
		this._stitchedTarget?.dispose();

	}

	// fills the gutters, so the edges of the charts don't blur into them
	prepareDenoiserInput( image ) {

		this._filledTarget = this._gutterFill.generate( image, this._filledTarget );
		return this._filledTarget.texture;

	}

	_finishMap() {

		const { _gutterFill, _seamStitch, _mapTarget } = this;
		this.renderTo( _mapTarget );

		// the seam stitch reads past the edges of the charts, so the gutters are filled before it too
		this._filledTarget = _gutterFill.generate( _mapTarget.texture, this._filledTarget );
		this._stitchedTarget = _seamStitch.generate( this._filledTarget.texture, this._stitchedTarget );
		_gutterFill.generate( this._stitchedTarget.texture, _mapTarget );

	}

}
