/** @import { WebGPURenderer } from 'three/webgpu' */
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';

/**
 * Base class for light caches, set with `WebGPUPathTracer.setLightCache`. A path that reaches a surface with cached light
 * adds that light and ends there. The cached light is the irradiance arriving at the surface, without its color.
 *
 * Subclasses replace these WGSL functions:
 * - "fns.canCache": ( diffuseShare ) -> bool, whether a surface can use the cache, from how much of the light it reflects
 *   is diffuse.
 * - "fns.getLight": ( position, hit, rayDistance, scatterPdf ) -> vec4f, the light cached at a hit, with an alpha of 0 to
 *   trace on instead. "scatterPdf" is the pdf the ray was sampled with, which camera rays, with a "hit.bounce" of 0, don't
 *   have.
 * - "fns.getCell": ( position, hit ) -> i32, the cell to store a hit's light in, or - 1 to not store it.
 * - "fns.addDistance": ( cell, distance ), adds how far the ray that left a hit got, or - 1 if it hit nothing.
 * - "fns.addLight": ( cell, light ), adds the light a finished path found to a cell.
 *
 * They can read "sceneSize" and "pathUpdates" from the kernel context.
 */
export class LightCache {

	constructor() {

		this.fns = {

			canCache: wgslTagFn/* wgsl */`
				fn canCache( diffuseShare: f32 ) -> bool {

					return true;

				}
			`,

			getLight: wgslTagFn/* wgsl */`
				fn getLight( position: vec3f, hit: ${ hitRecordStruct }, rayDistance: f32, scatterPdf: f32 ) -> vec4f {

					return vec4f( 0.0 );

				}
			`,

			getCell: wgslTagFn/* wgsl */`
				fn getCell( position: vec3f, hit: ${ hitRecordStruct } ) -> i32 {

					return - 1;

				}
			`,

			addDistance: wgslTagFn/* wgsl */`
				fn addDistance( cell: i32, distance: f32 ) -> void {}
			`,

			addLight: wgslTagFn/* wgsl */`
				fn addLight( cell: i32, light: vec3f ) -> void {}
			`,

		};

	}

	/**
	 * Called as samples finish, several times per frame when the frame budget allows.
	 *
	 * @param {WebGPURenderer} renderer
	 */
	update( /* renderer */ ) {

	}

	/**
	 * Called when the render starts over.
	 *
	 * @param {WebGPURenderer} renderer
	 * @param {boolean} sceneChanged - False when only the camera moved, so the light on the surfaces is the same.
	 */
	reset( /* renderer, sceneChanged */ ) {

	}

	dispose() {

	}

}
