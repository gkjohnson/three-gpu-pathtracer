/** @import { WebGPURenderer } from 'three/webgpu' */
import { LightmapCamera } from './LightmapCamera.js';
import { MapBaker } from './MapBaker.js';

/**
 * Path tracer that bakes a `lightMap` for a set of unwrapped meshes.
 */
export class LightmapBaker extends MapBaker {

	/**
	 * @param {WebGPURenderer} renderer
	 */
	constructor( renderer ) {

		super( renderer, new LightmapCamera() );

		// the clamps are tuned for renders, and lightmaps are PI times brighter
		this.clampDirect = 0;
		this.clampIndirect = 0;

	}

}
