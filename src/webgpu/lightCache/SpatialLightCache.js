import { StorageBufferAttribute, StructTypeNode } from 'three/webgpu';
import { globalId, storage, uniform } from 'three/tsl';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LightCache } from './LightCache.js';
import { ComputeKernel } from '../compute/ComputeKernel.js';
import { GPUStorageBufferAttribute } from '../GPUStorageBufferAttribute.js';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';
import { rand1, RNG_INDEX_LIGHT_CACHE } from '../nodes/random.wgsl.js';

const MIN_CELL_SIZE = 1e-4;

// how far a cell is looked up off its surface, in cells, so flat surfaces don't flicker between two layers of cells
const CELL_NORMAL_OFFSET = 0.25;

// the cells checked for a match before giving up
const MAX_PROBES = 8;

// the updates a cell goes without new samples before it's freed
const MAX_CELL_AGE = 1024;

// the samples added to a cell between updates are summed as integers, with their light limited so the sums fit in 32 bits
const LIGHT_SCALE = 4096;
const MAX_LIGHT = 1023;
const MAX_ADDED_SAMPLES = 1024;

const cellStruct = /* @__PURE__ */ new StructTypeNode( {
	light: 'vec3f',

	// the number of samples averaged into "light"
	history: 'float',

	// identifies the cell's place in the world, or 0 if it's empty
	key: { type: 'uint', atomic: true },

	// the updates since the last sample
	age: 'uint',

	samples: { type: 'uint', atomic: true },
	red: { type: 'uint', atomic: true },
	green: { type: 'uint', atomic: true },
	blue: { type: 'uint', atomic: true },
}, 'LightCell' );

// Returns two scrambled numbers for a cell, mixing in one value at a time with MurmurHash3's finalizer
const hashCellFn = /* @__PURE__ */ wgslTagFn/* wgsl */`
	fn hashLightCell( cell: vec4i ) -> vec2u {

		var hash = vec2u( 0x9e3779b9u, 0x7f4a7c15u );
		for ( var i = 0u; i < 4u; i ++ ) {

			hash = hash ^ vec2u( bitcast<u32>( cell[ i ] ) );
			hash = ( hash ^ ( hash >> vec2u( 16u ) ) ) * 0x85ebca6bu;
			hash = ( hash ^ ( hash >> vec2u( 13u ) ) ) * 0xc2b2ae35u;
			hash = hash ^ ( hash >> vec2u( 16u ) );

		}

		return hash;

	}
`;

// Averages the samples added to the cells since the last update into their light, or with "clear" set empties them
class UpdateLightCellsKernel extends ComputeKernel {

	constructor() {

		const params = {
			clear: uniform( 0, 'uint' ),
			historyDecay: uniform( 1 ),
			cells: storage( new StorageBufferAttribute( 1, 1 ), cellStruct ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( clear: u32, historyDecay: f32, globalId: vec3u ) -> void {

				let index = globalId.x;
				if ( index >= arrayLength( &${ params.cells } ) || atomicLoad( &${ params.cells }[ index ].key ) == 0u ) {

					return;

				}

				let cell = &${ params.cells }[ index ];
				let samples = min( atomicExchange( &cell.samples, 0u ), ${ MAX_ADDED_SAMPLES }u );
				let sum = vec3u(
					atomicExchange( &cell.red, 0u ),
					atomicExchange( &cell.green, 0u ),
					atomicExchange( &cell.blue, 0u ),
				);

				cell.age = select( cell.age + 1u, 0u, samples > 0u );
				if ( clear != 0u || cell.age > ${ MAX_CELL_AGE }u ) {

					atomicStore( &cell.key, 0u );
					cell.history = 0.0;
					cell.age = 0u;

				} else if ( samples > 0u ) {

					let light = vec3f( sum ) / ( ${ LIGHT_SCALE } * f32( samples ) );
					cell.history = cell.history * historyDecay + f32( samples );
					cell.light = mix( cell.light, light, f32( samples ) / cell.history );

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

/**
 * Light cache storing the light found by earlier paths in a grid of world space cells. It needs no uvs or baking, and keeps
 * updating while rendering. The light is kept when the camera moves, and starts over when the scene changes.
 *
 * @param {Object} [options]
 * @param {number} [options.capacity=262144] - The most cells stored, at 48 bytes each.
 * @param {number} [options.cellSize=0.04] - The largest size of a cell, as a fraction of its distance to the camera.
 * @param {number} [options.refreshChance=0.125] - The share of paths that trace on past cached light to keep it up to date.
 * @param {number} [options.minSamples=16] - The samples a cell needs before it's used. Fewer use it sooner, with more noise.
 * @param {number} [options.historyDecay=0.98] - How much a cell's older samples count for after each update. Lower values
 *   follow changes in the light faster, with more noise.
 */
export class SpatialLightCache extends LightCache {

	constructor( options = {} ) {

		super();

		const {
			capacity = 2 ** 18,
			cellSize = 0.04,
			refreshChance = 0.125,
			minSamples = 16,
			historyDecay = 0.98,
		} = options;

		this.cells = new GPUStorageBufferAttribute( capacity, cellStruct.getLength() );
		this.cells.name = 'Light Cells';

		this.updateKernel = new UpdateLightCellsKernel().setWorkgroupSize( 64, 1, 1 );
		this.updateKernel.cells = this.cells;
		this.updateKernel.historyDecay = historyDecay;

		this.cellSizeNode = uniform( cellSize );
		this.refreshChanceNode = uniform( refreshChance );
		this.minSamplesNode = uniform( minSamples );

		const cells = storage( this.cells, cellStruct ).setName( 'light_cells' );
		const cameraPosition = contextProxy( 'camera.position' );

		// the size of the cells at a point, as a power of two so neighboring sizes line up
		const getCellSizeFn = wgslTagFn/* wgsl */`
			fn getLightCellSize( position: vec3f ) -> f32 {

				let size = distance( position, ${ cameraPosition } ) * ${ this.cellSizeNode };
				return ldexp( 1.0, i32( floor( log2( max( size, ${ MIN_CELL_SIZE } ) ) ) ) );

			}
		`;

		// Returns the index of the cell at a surface, or - 1 if there's none. "canAdd" claims an empty one for it
		const findCellFn = wgslTagFn/* wgsl */`
			fn findLightCell( position: vec3f, normal: vec3f, size: f32, canAdd: bool ) -> i32 {

				let coord = vec3i( floor( position / size + normal * ${ CELL_NORMAL_OFFSET } ) );

				// surfaces facing different ways get their own cells, by which of 27 ways the normal rounds to
				let facing = dot( vec3i( round( normal ) ), vec3i( 1, 3, 9 ) );

				// where to start looking, and what identifies the cell there
				let hash = ${ hashCellFn }( vec4i( coord, bitcast<i32>( size ) + facing ) );
				let key = max( hash.y, 1u );
				let capacity = arrayLength( &${ cells } );

				// freed cells leave gaps, so the cell can be past an empty one
				var emptyCell = - 1;
				for ( var i = 0u; i < ${ MAX_PROBES }u; i ++ ) {

					let index = i32( ( hash.x + i ) % capacity );
					let cellKey = atomicLoad( &${ cells }[ index ].key );
					if ( cellKey == key ) {

						return index;

					}

					if ( cellKey == 0u && emptyCell == - 1 ) {

						emptyCell = index;

					}

				}

				if ( ! canAdd || emptyCell == - 1 ) {

					return - 1;

				}

				// another path may claim the cell first
				let result = atomicCompareExchangeWeak( &${ cells }[ emptyCell ].key, 0u, key );
				let isClaimed = result.exchanged || result.old_value == key;
				return select( - 1, emptyCell, isClaimed );

			}
		`;

		this.fns.getLight = wgslTagFn/* wgsl */`
			fn getLight( position: vec3f, hit: ${ hitRecordStruct }, rayDistance: f32, scatterPdf: f32 ) -> vec4f {

				// About how far apart neighboring rays land. They spread out with distance, and a high pdf means they left close
				// together
				let raySpread = rayDistance / sqrt( scatterPdf );
				let cellSize = ${ getCellSizeFn }( position );

				// The cells would show as blocks to the camera, and where rays land closer together than the cells, as in corners
				// and reflections. Some other paths trace on too, to keep the cells up to date
				let showsCells = hit.bounce == 0u || raySpread < cellSize;
				if ( showsCells || ${ rand1 }( ${ RNG_INDEX_LIGHT_CACHE } ) < ${ this.refreshChanceNode } ) {

					return vec4f( 0.0 );

				}

				// the next larger and smaller cells stand in until the surface's own has enough samples, as when the camera moves
				let sizes = cellSize * vec3f( 1.0, 2.0, 0.5 );
				for ( var i = 0u; i < 3u; i ++ ) {

					let cell = ${ findCellFn }( position, hit.normal, sizes[ i ], false );
					if ( cell != - 1 && ${ cells }[ cell ].history >= ${ this.minSamplesNode } ) {

						return vec4f( ${ cells }[ cell ].light, 1.0 );

					}

				}

				return vec4f( 0.0 );

			}
		`;

		this.fns.getCell = wgslTagFn/* wgsl */`
			fn getCell( position: vec3f, hit: ${ hitRecordStruct } ) -> i32 {

				return ${ findCellFn }( position, hit.normal, ${ getCellSizeFn }( position ), true );

			}
		`;

		this.fns.addLight = wgslTagFn/* wgsl */`
			fn addLight( cell: i32, light: vec3f ) -> void {

				// the most samples the sums below have room for
				if ( atomicAdd( &${ cells }[ cell ].samples, 1u ) >= ${ MAX_ADDED_SAMPLES }u ) {

					return;

				}

				let value = vec3u( clamp( light, vec3f( 0.0 ), vec3f( ${ MAX_LIGHT } ) ) * ${ LIGHT_SCALE } + 0.5 );
				atomicAdd( &${ cells }[ cell ].red, value.r );
				atomicAdd( &${ cells }[ cell ].green, value.g );
				atomicAdd( &${ cells }[ cell ].blue, value.b );

			}
		`;

	}

	// averages the new samples into the cells
	update( renderer ) {

		this._runUpdate( renderer, 0 );

	}

	// Cells are filled from each other, which would keep the light from before a scene change going, so it's cleared
	reset( renderer, sceneChanged ) {

		if ( sceneChanged ) {

			this._runUpdate( renderer, 1 );

		}

	}

	dispose() {

		this.updateKernel.dispose();
		this.cells.dispose();

	}

	_runUpdate( renderer, clear ) {

		const { updateKernel, cells } = this;
		updateKernel.clear = clear;
		renderer.compute( updateKernel.kernel, updateKernel.getDispatchSize( cells.count, 1, 1 ) );

	}

}
