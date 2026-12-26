/** @import { Object3D, WebGPURenderer } from 'three/webgpu' */
import { Color, Scene } from 'three/webgpu';
import { AOMapCamera } from './AOMapCamera.js';
import { AOMapShadingModel } from './AOMapShadingModel.js';
import { MapBaker } from './MapBaker.js';

/**
 * Path tracer that bakes an `aoMap` for a set of unwrapped meshes. Its denoiser needs `useAuxiliaryBuffers` off.
 */
export class AOMapBaker extends MapBaker {

	/**
	 * Distance at which surfaces stop counting.
	 * @type {number}
	 */
	get radius() {

		return this.getShadingModel().radius.value;

	}

	set radius( v ) {

		this.getShadingModel().radius.value = v;
		this.reset();

	}

	/**
	 * Whether surfaces count less further away.
	 * @type {boolean}
	 */
	get falloff() {

		return this.getShadingModel().falloff.value === 1;

	}

	set falloff( v ) {

		this.getShadingModel().falloff.value = v ? 1 : 0;
		this.reset();

	}

	/**
	 * @param {WebGPURenderer} renderer
	 */
	constructor( renderer ) {

		super( renderer, new AOMapCamera() );
		this.setShadingModel( new AOMapShadingModel() );

	}

	/**
	 * @param {Object3D} scene
	 * @param {Object3D} root - The meshes to bake, which don't have to be in the scene.
	 */
	async setScene( scene, root ) {

		// rays that hit nothing need to read white, so wrap the scene rather than change its background
		const whiteScene = new Scene();
		whiteScene.background = new Color( 0xffffff );
		whiteScene.children.push( scene );
		await super.setScene( whiteScene, root );

	}

}
