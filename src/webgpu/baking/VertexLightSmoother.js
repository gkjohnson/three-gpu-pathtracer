/** @import { WebGPURenderer } from 'three/webgpu' */
/** @import { VertexLightmapCamera } from './VertexLightmapCamera.js' */
import { RGBAIntegerFormat, StorageBufferAttribute, UnsignedIntType } from 'three/webgpu';
import { globalId, storage, texture, uniform } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from '../compute/ComputeKernel.js';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';
import { TRIANGLE_ENTRY_LENGTH } from './VertexLightmapCamera.js';

const createLightNode = () => storage( new StorageBufferAttribute( 1, 4 ), 'vec4f' );

// Averages each vertex's light with that of the vertices it shares triangles with, of those that have any. Vertices at a hard
// edge share none, so the light doesn't cross it
class VertexSmoothKernel extends ComputeKernel {

	constructor() {

		const params = {
			light: createLightNode().toReadOnly(),
			result: createLightNode(),
			triangles: texture( new LinearDataTexture( new Uint32Array( 4 ), 4, RGBAIntegerFormat, UnsignedIntType ) ),
			vertexCount: uniform( 0, 'uint' ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				if ( globalId.x >= 2u * ${ params.vertexCount } ) {

					return;

				}

				// the backs come after the fronts
				let vertex = globalId.x % ${ params.vertexCount };
				let side = globalId.x - vertex;
				let own = ${ params.light }[ globalId.x ];
				let range = ${ linearTextureLoadUintFn }( ${ params.triangles }, vertex );
				var sum = vec4f( 0.0 );
				for ( var i = range.x; i < range.y; i += ${ TRIANGLE_ENTRY_LENGTH }u ) {

					sum += own;
					sum += ${ params.light }[ side + ${ linearTextureLoadUintFn }( ${ params.triangles }, i + 1u ).w ];
					sum += ${ params.light }[ side + ${ linearTextureLoadUintFn }( ${ params.triangles }, i + 2u ).w ];

				}

				${ params.result }[ globalId.x ] = select( own, sum / max( sum.a, 1.0 ), sum.a > 0.0 );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

/**
 * Clears up the noise in light baked into vertices, separately from the bake. The bake never reads the smoothed light, so it
 * stays unbiased.
 *
 * ```js
 * const smoother = new VertexLightSmoother( renderer );
 * baker.addEventListener( 'update', ( { camera } ) => smoother.smooth( camera ) );
 * ```
 */
export class VertexLightSmoother {

	/**
	 * @param {WebGPURenderer} renderer
	 * @param {Object} [options]
	 * @param {number} [options.iterations=4] - How far the light is averaged with the vertices around, two steps for each.
	 */
	constructor( renderer, options = {} ) {

		const { iterations = 4 } = options;
		this.iterations = iterations;

		this._renderer = renderer;
		this._kernel = new VertexSmoothKernel();

		// written and read in turns with the light
		this._other = new StorageBufferAttribute( 1, 4 );

	}

	/**
	 * Smooths the light a camera has read from its bake, in place.
	 *
	 * @param {VertexLightmapCamera} camera
	 */
	smooth( camera ) {

		const { _renderer, _kernel } = this;
		const { light, triangles, vertexCount } = camera;
		if ( this._other.count !== light.count ) {

			this._other.dispose();
			this._other = new StorageBufferAttribute( light.count, 4 );

		}

		const { _other } = this;
		const step = ( from, to ) => {

			_kernel.light = from;
			_kernel.result = to;
			_renderer.compute( _kernel.kernel, _kernel.getDispatchSize( 2 * vertexCount ) );

		};

		_kernel.triangles = triangles.value;
		_kernel.vertexCount = vertexCount;
		for ( let i = 0; i < this.iterations; i ++ ) {

			step( light, _other );
			step( _other, light );

		}

	}

	dispose() {

		this._kernel.dispose();
		this._other.dispose();

	}

}
