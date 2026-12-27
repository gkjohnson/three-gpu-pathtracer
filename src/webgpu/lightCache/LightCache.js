/** @import { PathTracerBackend } from '../PathTracerBackend.js' */
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';

/**
 * Base class for light caches, set with `WebGPUPathTracer.setLightCache`. A path that reaches a surface with cached light
 * adds that light and ends there. The cached light is the irradiance arriving at the surface, without its color.
 *
 * Subclasses replace these WGSL functions:
 * - "fns.getLight": ( position, hit, rayDistance, scatterPdf ) -> vec4f, the light cached at a hit, with an alpha of 0 to
 *   trace on instead. "scatterPdf" is the pdf the ray was sampled with, which camera rays, with a "hit.bounce" of 0, don't
 *   have.
 * - "fns.getCell": ( position, hit ) -> u32, the cell to store a hit's light in, or 0 to not store it.
 * - "fns.addLight": ( cell, light ), adds the light a finished path found to a cell.
 */
export class LightCache {

	constructor() {

		this.fns = {

			getLight: wgslTagFn/* wgsl */`
				fn getLight( position: vec3f, hit: ${ hitRecordStruct }, rayDistance: f32, scatterPdf: f32 ) -> vec4f {

					return vec4f( 0.0 );

				}
			`,

			getCell: wgslTagFn/* wgsl */`
				fn getCell( position: vec3f, hit: ${ hitRecordStruct } ) -> u32 {

					return 0u;

				}
			`,

			addLight: wgslTagFn/* wgsl */`
				fn addLight( cell: u32, light: vec3f ) -> void {}
			`,

		};

	}

	/**
	 * Called as samples finish, several times per frame when the frame budget allows.
	 *
	 * @param {PathTracerBackend} backend
	 */
	update( /* backend */ ) {

	}

	/**
	 * Called when the render starts over.
	 *
	 * @param {PathTracerBackend} backend
	 * @param {boolean} sceneChanged - False when only the camera moved, so the light on the surfaces is the same.
	 */
	reset( /* backend, sceneChanged */ ) {

	}

	dispose() {

	}

}
