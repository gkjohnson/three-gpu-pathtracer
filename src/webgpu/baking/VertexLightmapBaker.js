/** @import { DirectionalLight, Scene, WebGPURenderer } from 'three/webgpu' */
import { DoubleSide, EventDispatcher, StorageBufferAttribute, Vector2 } from 'three/webgpu';
import { WebGPUPathTracer } from '../WebGPUPathTracer.js';
import { VertexLightmapCamera } from './VertexLightmapCamera.js';
import { VertexLightmapShadingModel } from './VertexLightmapShadingModel.js';

// The bake reads its own result, which starts out dark, so it starts over this many times after a few samples
const WARMUPS = 3;
const WARMUP_SAMPLES = 3;

// the samples between updates of the vertex attributes
const UPDATE_SAMPLES = 5;

// the share of the samples that finishes the bake, since the last few vertices take a pass each for little work
const FINISHED_SHARE = 0.98;

const _size = /* @__PURE__ */ new Vector2();

const getMaterials = mesh => [ mesh.material ].flat();

/**
 * Fired every few samples and once the bake is done, before the light is written to the vertex attributes, so a listener can
 * process the camera's `light` first, such as with `VertexLightSmoother`.
 * @event VertexLightmapBaker#update
 * @property {VertexLightmapCamera} camera
 */

/**
 * Bakes the light of a scene into its vertices. Every mesh gets a vertex attribute with the light arriving at each vertex, its
 * irradiance, so a material displays it as its color times the attribute over PI. The alpha is zero until a vertex has light.
 * Meshes lit on both sides also get one for their backs, named with "Back" at the end.
 *
 * ```js
 * const baker = new VertexLightmapBaker( renderer );
 * await baker.setScene( scene );
 *
 * // every frame, until "complete"
 * baker.update();
 * ```
 *
 * The attributes are stored on the geometry, so meshes placed differently need their own geometries. Instanced and batched
 * meshes, and glass, aren't baked.
 */
export class VertexLightmapBaker extends EventDispatcher {

	/**
	 * @param {WebGPURenderer} renderer
	 * @param {Object} [options]
	 * @param {string} [options.attributeName='irradiance'] - The vertex attribute to write, with four components.
	 * @param {number} [options.samples=32] - Samples taken per vertex.
	 * @param {Array<DirectionalLight>} [options.liveLights=[]] - Lights the app adds itself. Only what they light is baked.
	 */
	constructor( renderer, options = {} ) {

		super();

		const { attributeName = 'irradiance', samples = 32, liveLights = [] } = options;
		this.attributeName = attributeName;
		this.liveLights = liveLights;

		/**
		 * Whether the bake has finished.
		 * @type {boolean}
		 * @readonly
		 */
		this.complete = false;

		/**
		 * The path tracer that renders the bake, with the vertices in place of pixels.
		 * @type {WebGPUPathTracer}
		 * @readonly
		 */
		this.pathTracer = new WebGPUPathTracer( renderer );

		const { pathTracer } = this;
		pathTracer.synchronizeRenderSize = false;
		pathTracer.renderToCanvas = false;
		pathTracer.dynamicLowRes = false;
		pathTracer.renderDelay = 0;
		pathTracer.maxSamples = samples;

		// the clamps are tuned for a display, and would cut the light from the bake
		pathTracer.clampDirect = 0;
		pathTracer.clampIndirect = 0;

		this._camera = null;
		this._shadingModel = null;
		this._warmups = 0;
		this._nextUpdate = 0;
		this._isMeasuring = false;

		// counts "setScene" calls, so only the latest one starts the bake
		this._sceneId = 0;

	}

	/**
	 * Sets the scene to bake and starts over. Call it again when anything in the scene changes.
	 *
	 * @param {Scene} scene
	 * @returns {Promise<void>}
	 */
	async setScene( scene ) {

		const { pathTracer, liveLights } = this;
		const sceneId = ++ this._sceneId;
		const isGlass = material => pathTracer.getShadingModel().isVolumeMaterial( material );

		this.complete = false;
		this._disposeCamera();
		const camera = new VertexLightmapCamera( scene, {
			filter: mesh => ! getMaterials( mesh ).some( isGlass ),
			isTwoSided: mesh => getMaterials( mesh ).some( material => material.side === DoubleSide || material.transmission > 0 ),
		} );

		// added before the first light, so that the app can already draw the meshes
		const { attributeName } = this;
		camera.forEachMesh( mesh => {

			updateAttribute( mesh.geometry, attributeName );
			if ( camera.isTwoSided( mesh ) ) {

				updateAttribute( mesh.geometry, `${ attributeName }Back` );

			}

		} );

		camera.getSize( _size );
		pathTracer.setSize( _size.x, _size.y );
		this._shadingModel = new VertexLightmapShadingModel( camera, liveLights );
		pathTracer.setShadingModel( this._shadingModel );
		await pathTracer.setScene( scene, camera );
		if ( sceneId === this._sceneId ) {

			this._warmups = WARMUPS;
			this._nextUpdate = 0;
			this._camera = camera;

		}

	}

	/**
	 * Takes samples and brings the vertex attributes up to date. Call it every frame.
	 */
	update() {

		if ( this._camera === null || this.complete ) {

			return;

		}

		this.pathTracer.renderSample();
		if ( ! this._isMeasuring ) {

			this._measure();

		}

	}

	dispose() {

		this._sceneId ++;
		this._disposeCamera();
		this.pathTracer.dispose();

	}

	// writes the light so far every few samples once every vertex has some, and starts over or finishes by how many there are
	async _measure() {

		const { attributeName, pathTracer, _camera } = this;
		this._isMeasuring = true;
		const { min, avg } = await pathTracer.getSampleCountsAsync();
		this._isMeasuring = false;
		if ( min === 0 || _camera !== this._camera || _camera === null ) {

			return;

		}

		const isWarm = this._warmups > 0 && avg >= WARMUP_SAMPLES;
		const isFinished = this._warmups === 0 && avg >= FINISHED_SHARE * pathTracer.maxSamples;
		if ( ! isWarm && ! isFinished && avg < this._nextUpdate ) {

			return;

		}

		this._nextUpdate = avg + UPDATE_SAMPLES;
		_camera.updateLight( pathTracer );
		this.dispatchEvent( { type: 'update', camera: _camera } );
		_camera.forEachMesh( mesh => {

			const { attributes } = mesh.geometry;
			const back = _camera.isTwoSided( mesh ) ? attributes[ `${ attributeName }Back` ] : null;
			_camera.copyToAttributes( pathTracer, mesh, attributes[ attributeName ], back );

		} );

		if ( isWarm ) {

			this._warmups --;
			this._nextUpdate = UPDATE_SAMPLES;
			pathTracer.reset();

		} else if ( isFinished ) {

			this.complete = true;

		}

	}

	_disposeCamera() {

		this._camera?.dispose();
		this._shadingModel?.dispose();
		this._camera = null;
		this._shadingModel = null;

	}

}

// gives a geometry an attribute to bake into, unless it has a fitting one
function updateAttribute( geometry, name ) {

	const { count } = geometry.attributes.position;
	if ( geometry.attributes[ name ]?.count !== count ) {

		geometry.setAttribute( name, new StorageBufferAttribute( count, 4 ) );

	}

}
