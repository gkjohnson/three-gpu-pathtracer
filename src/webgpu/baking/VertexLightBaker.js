/** @import { Object3D, Scene, WebGPURenderer } from 'three/webgpu' */
import { FloatType, NearestFilter, RenderTarget } from 'three/webgpu';
import { VertexLightBakeCamera } from './VertexLightBakeCamera.js';
import { WebGPUPathTracer } from '../WebGPUPathTracer.js';

/**
 * Path tracer that bakes light into a `bakedLight` vertex attribute on a set of meshes, for use as a material's
 * `lightMapNode`.
 *
 * Meshes need normals and can't share a geometry. Instanced and batched meshes aren't baked. Double sided meshes only bake
 * their front, so add a flipped copy of the triangles to bake both sides.
 */
export class VertexLightBaker extends WebGPUPathTracer {

	/**
	 * @param {WebGPURenderer} renderer
	 */
	constructor( renderer ) {

		super( renderer );
		this.synchronizeRenderSize = false;
		this.renderToCanvas = false;
		this.dynamicLowRes = false;
		this.minSamples = 0;
		this.maxSamples = 64;

		// the clamps are tuned for renders, and baked light is PI times brighter
		this.clampDirect = 0;
		this.clampIndirect = 0;

		this._vertexCamera = new VertexLightBakeCamera();
		this._vertexTarget = new RenderTarget( 1, 1, {
			type: FloatType,
			depthBuffer: false,
			minFilter: NearestFilter,
			magFilter: NearestFilter,
		} );

	}

	/**
	 * @param {Scene} scene
	 * @param {Object3D} root - The meshes to bake, which don't have to be in the scene.
	 */
	async setScene( scene, root ) {

		this._vertexCamera.root = root;
		await super.setScene( scene, this._vertexCamera );

	}

	renderSample() {

		super.renderSample();
		if ( ! this.complete ) {

			this.renderTo( this._vertexTarget, { output: 'accumulated' } );
			this._vertexCamera.updateAttributes( this.renderer, this._vertexTarget.texture );

		}

	}

	dispose() {

		super.dispose();
		this._vertexCamera.dispose();
		this._vertexTarget.dispose();

	}

}
