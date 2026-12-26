import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, globalId } from 'three/tsl';
import { ComputeKernel } from './ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { lightCellStruct, LIGHT_CELL_SCALE, LIGHT_CELL_MAX_SAMPLES } from '../nodes/structs.wgsl.js';

// the updates a cell goes without new samples before it's freed
const MAX_CELL_AGE = 1024;

// how much older samples count for after each update. The early ones are missing bounces the cells didn't have yet
const HISTORY_DECAY = 0.98;

// Averages the samples added to the cells of a "SpatialLightCache" since the last update into their light, or with "clear"
// set empties them
export class UpdateLightCellsKernel extends ComputeKernel {

	constructor() {

		const params = {
			clear: uniform( 0, 'uint' ),
			cells: storage( new StorageBufferAttribute( 1, 1 ), lightCellStruct ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( clear: u32, globalId: vec3u ) -> void {

				let index = globalId.x;
				if ( index >= arrayLength( &${ params.cells } ) || atomicLoad( &${ params.cells }[ index ].key ) == 0u ) {

					return;

				}

				let samples = min( atomicExchange( &${ params.cells }[ index ].samples, 0u ), ${ LIGHT_CELL_MAX_SAMPLES }u );
				let sum = vec3u(
					atomicExchange( &${ params.cells }[ index ].red, 0u ),
					atomicExchange( &${ params.cells }[ index ].green, 0u ),
					atomicExchange( &${ params.cells }[ index ].blue, 0u ),
				);

				let age = select( ${ params.cells }[ index ].age + 1u, 0u, samples > 0u );
				if ( clear != 0u || age > ${ MAX_CELL_AGE }u ) {

					atomicStore( &${ params.cells }[ index ].key, 0u );
					${ params.cells }[ index ].history = 0.0;
					${ params.cells }[ index ].age = 0u;
					return;

				}

				${ params.cells }[ index ].age = age;
				if ( samples > 0u ) {

					let light = vec3f( sum ) / ( ${ LIGHT_CELL_SCALE } * f32( samples ) );
					let history = ${ params.cells }[ index ].history * ${ HISTORY_DECAY } + f32( samples );
					${ params.cells }[ index ].light = mix( ${ params.cells }[ index ].light, light, f32( samples ) / history );
					${ params.cells }[ index ].history = history;

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
