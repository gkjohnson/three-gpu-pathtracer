import { StorageBufferAttribute, StructTypeNode } from 'three/webgpu';
import { globalId, storage, uniform } from 'three/tsl';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LightCache } from './LightCache.js';
import { ComputeKernel } from '../compute/ComputeKernel.js';
import { GPUStorageBufferAttribute } from '../GPUStorageBufferAttribute.js';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';
import { rand1, RNG_INDEX_LIGHT_CACHE } from '../nodes/random.wgsl.js';

// the size of the largest cells, as a fraction of the scene's size, and how many times they can halve
const START_CELL_SIZE = 1 / 32;
const MAX_SPLITS = 12;

// how close a cell's surroundings are before it splits, as its size over the distance to them, and the rays needed to tell
const SPLIT_CLOSENESS = 0.3;
const MIN_CLOSENESS_RAYS = 16;

// the free slots needed to add a smaller cell, which leaves room for cells in new places
const MIN_FREE_SLOTS = 6;

// how far a cell is looked up off its surface, in cells, so flat surfaces don't flicker between two layers of cells
const CELL_NORMAL_OFFSET = 0.25;

// the slots a cell can be in
const MAX_PROBES = 8;

// the updates a cell goes without new samples before it's freed
const MAX_CELL_AGE = 1024;

// the samples added to a cell between updates are summed as integers, with their light limited so the sums fit in 32 bits
const LIGHT_SCALE = 256;
const MAX_LIGHT = 1023;
const MAX_ADDED_SAMPLES = 16384;

// the most rays added to a cell's "closenessSum" between updates, which counts them in its upper 16 bits
const MAX_ADDED_RAYS = 200;

const cellStruct = /* @__PURE__ */ new StructTypeNode( {
	light: 'vec3f',

	// the number of samples averaged into "light"
	history: 'float',

	// identifies the cell's place in the world, or 0 if it's empty
	key: { type: 'uint', atomic: true },

	// the updates since the last sample, and since the cell was added
	age: 'uint',
	updates: 'uint',

	// the larger cell around this one, or - 1
	parent: 'int',

	// the samples added since the last update
	samples: { type: 'uint', atomic: true },
	red: { type: 'uint', atomic: true },
	green: { type: 'uint', atomic: true },
	blue: { type: 'uint', atomic: true },

	// the cell's size over the distance rays travel from it, averaged over "closenessHistory" rays
	size: 'float',
	closeness: 'float',
	closenessHistory: 'float',
	closenessSum: { type: 'uint', atomic: true },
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

// Rounds light to an integer, up or down at random so light too dim for the integers still adds up
const quantizeLightFn = /* @__PURE__ */ wgslTagFn/* wgsl */`
	fn quantizeLight( light: vec3f ) -> vec3u {

		let hash = bitcast<vec3u>( light ) * 0x9e3779b9u;
		let random = vec3f( ( hash ^ ( hash >> vec3u( 15u ) ) ) & vec3u( 0xffffu ) ) / 65536.0;
		return vec3u( clamp( light, vec3f( 0.0 ), vec3f( ${ MAX_LIGHT } ) ) * ${ LIGHT_SCALE } + random );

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

				let closenessSum = atomicExchange( &cell.closenessSum, 0u );
				cell.updates ++;
				cell.age = select( cell.age + 1u, 0u, samples > 0u );
				if ( clear != 0u || cell.age > ${ MAX_CELL_AGE }u ) {

					atomicStore( &cell.key, 0u );
					cell.history = 0.0;
					cell.age = 0u;
					cell.updates = 0u;
					cell.parent = - 1;
					cell.closeness = 0.0;
					cell.closenessHistory = 0.0;
					return;

				}

				if ( samples > 0u ) {

					let light = vec3f( sum ) / ( ${ LIGHT_SCALE } * f32( samples ) );
					cell.history = cell.history * historyDecay + f32( samples );
					cell.light = mix( cell.light, light, f32( samples ) / cell.history );

				}

				let rays = f32( closenessSum >> 16u );
				if ( rays > 0.0 ) {

					let closeness = f32( closenessSum & 0xffffu ) / ( 255.0 * rays );
					cell.closenessHistory = cell.closenessHistory * historyDecay + rays;
					cell.closeness = mix( cell.closeness, closeness, rays / cell.closenessHistory );

				}

				// the samples also go into the larger cell around it, which stands in for smaller ones that are still filling up
				if ( samples > 0u && cell.parent != - 1 ) {

					let parent = &${ params.cells }[ cell.parent ];
					let maxSamples = ${ MAX_ADDED_SAMPLES / 2 }u;
					if ( atomicLoad( &parent.key ) != 0u && atomicLoad( &parent.samples ) < maxSamples ) {

						let addedSamples = min( samples, maxSamples );
						let addedSum = vec3u( vec3f( sum ) * f32( addedSamples ) / f32( samples ) );
						atomicAdd( &parent.samples, addedSamples );
						atomicAdd( &parent.red, addedSum.r );
						atomicAdd( &parent.green, addedSum.g );
						atomicAdd( &parent.blue, addedSum.b );

					}

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

/**
 * Light cache storing the light found by earlier paths in a grid of world space cells, which are smaller where surfaces are
 * close together. It needs no uvs or baking, and keeps updating while rendering. The light is kept when the camera moves,
 * and starts over when the scene changes.
 *
 * @param {Object} [options]
 * @param {number} [options.capacity=262144] - The most cells stored, at 64 bytes each.
 * @param {number} [options.refreshChance=0.03125] - The share of paths that trace on past cached light to keep it up to date.
 * @param {number} [options.minSamples=16] - The samples a cell needs before it's used. Fewer use it sooner, with more noise.
 * @param {number} [options.historyDecay=0.98] - How much a cell's older samples count for after each update. Lower values
 *   follow changes in the light faster, with more noise.
 */
export class SpatialLightCache extends LightCache {

	constructor( options = {} ) {

		super();

		const {
			capacity = 2 ** 18,
			refreshChance = 1 / 32,
			minSamples = 16,
			historyDecay = 0.98,
		} = options;

		this.cells = new GPUStorageBufferAttribute( capacity, cellStruct.getLength() );
		this.cells.name = 'Light Cells';

		this.updateKernel = new UpdateLightCellsKernel().setWorkgroupSize( 64, 1, 1 );
		this.updateKernel.cells = this.cells;
		this.updateKernel.historyDecay = historyDecay;

		this.refreshChanceNode = uniform( refreshChance );
		this.minSamplesNode = uniform( minSamples );

		const cells = storage( this.cells, cellStruct ).setName( 'light_cells' );
		const sceneSize = contextProxy( 'sceneSize' );
		const pathUpdates = contextProxy( 'pathUpdates' );

		// the size of the largest cells, as a power of two so the sizes line up
		const getStartSizeFn = wgslTagFn/* wgsl */`
			fn getStartCellSize() -> f32 {

				return ldexp( 1.0, i32( floor( log2( ${ sceneSize } * ${ START_CELL_SIZE } ) ) ) );

			}
		`;

		// whether the surfaces around a cell are close enough that its light needs smaller cells
		const isSplitFn = wgslTagFn/* wgsl */`
			fn isLightCellSplit( cell: i32 ) -> bool {

				let isKnown = ${ cells }[ cell ].closenessHistory >= ${ MIN_CLOSENESS_RAYS };
				return isKnown && ${ cells }[ cell ].closeness > ${ SPLIT_CLOSENESS };

			}
		`;

		// Whether a cell has enough samples to use. Short paths finish first and found less light, so it waits for longer ones
		const isReadyFn = wgslTagFn/* wgsl */`
			fn isLightCellReady( cell: i32 ) -> bool {

				return ${ cells }[ cell ].history >= ${ this.minSamplesNode } && ${ cells }[ cell ].updates >= ${ pathUpdates };

			}
		`;

		// Returns the index of the cell at a surface, or - 1 if there's none. It's added if "minFreeSlots" of the slots it can
		// be in are free, or never with 0
		const findCellFn = wgslTagFn/* wgsl */`
			fn findLightCell( position: vec3f, normal: vec3f, size: f32, minFreeSlots: u32 ) -> i32 {

				let coord = vec3i( floor( position / size + normal * ${ CELL_NORMAL_OFFSET } ) );

				// surfaces facing different ways get their own cells, by which of 27 ways the normal rounds to
				let facing = dot( vec3i( round( normal ) ), vec3i( 1, 3, 9 ) );

				// where to start looking, and what identifies the cell there
				let hash = ${ hashCellFn }( vec4i( coord, bitcast<i32>( size ) + facing ) );
				let key = max( hash.y, 1u );
				let capacity = arrayLength( &${ cells } );

				// freed cells leave gaps, so the cell can be past an empty slot
				var freeSlot = - 1;
				var freeSlotCount = 0u;
				for ( var i = 0u; i < ${ MAX_PROBES }u; i ++ ) {

					let index = i32( ( hash.x + i ) % capacity );
					let cellKey = atomicLoad( &${ cells }[ index ].key );
					if ( cellKey == key ) {

						return index;

					}

					if ( cellKey == 0u ) {

						freeSlot = select( freeSlot, index, freeSlotCount == 0u );
						freeSlotCount ++;

					}

				}

				if ( minFreeSlots == 0u || freeSlotCount < minFreeSlots ) {

					return - 1;

				}

				// another path may claim the slot first
				let result = atomicCompareExchangeWeak( &${ cells }[ freeSlot ].key, 0u, key );
				let isClaimed = result.exchanged || result.old_value == key;
				return select( - 1, freeSlot, isClaimed );

			}
		`;

		// Uses the smallest cell that's ready
		this.fns.getLight = wgslTagFn/* wgsl */`
			fn getLight( position: vec3f, hit: ${ hitRecordStruct }, raySpread: f32 ) -> vec4f {

				// Some paths trace on to keep the cells up to date
				if ( hit.bounce == 0u || ${ rand1 }( ${ RNG_INDEX_LIGHT_CACHE } ) < ${ this.refreshChanceNode } ) {

					return vec4f( 0.0 );

				}

				var light = vec4f( 0.0 );
				var size = ${ getStartSizeFn }();
				for ( var i = 0u; i <= ${ MAX_SPLITS }u; i ++ ) {

					let cell = ${ findCellFn }( position, hit.normal, size, 0u );
					if ( cell == - 1 ) {

						break;

					}

					// cells larger than the gap between rays would show as blocks, as in corners and reflections
					if ( size <= raySpread && ${ isReadyFn }( cell ) ) {

						light = vec4f( ${ cells }[ cell ].light, 1.0 );

					}

					if ( ! ${ isSplitFn }( cell ) ) {

						break;

					}

					size *= 0.5;

				}

				return light;

			}
		`;

		// Finds the smallest cell, adding the ones that are missing
		this.fns.getCell = wgslTagFn/* wgsl */`
			fn getCell( position: vec3f, hit: ${ hitRecordStruct } ) -> i32 {

				var result = - 1;
				var size = ${ getStartSizeFn }();
				for ( var i = 0u; i <= ${ MAX_SPLITS }u; i ++ ) {

					let minFreeSlots = select( ${ MIN_FREE_SLOTS }u, 1u, i == 0u );
					let cell = ${ findCellFn }( position, hit.normal, size, minFreeSlots );
					if ( cell == - 1 ) {

						break;

					}

					${ cells }[ cell ].size = size;
					${ cells }[ cell ].parent = result;
					result = cell;
					if ( ! ${ isSplitFn }( cell ) ) {

						break;

					}

					size *= 0.5;

				}

				return result;

			}
		`;

		this.fns.addDistance = wgslTagFn/* wgsl */`
			fn addDistance( cell: i32, distance: f32 ) -> void {

				if ( ( atomicLoad( &${ cells }[ cell ].closenessSum ) >> 16u ) >= ${ MAX_ADDED_RAYS }u ) {

					return;

				}

				// one ray in the upper 16 bits, and its closeness in the lower ones
				let closeness = select( 0.0, saturate( ${ cells }[ cell ].size / distance ), distance > 0.0 );
				atomicAdd( &${ cells }[ cell ].closenessSum, ( 1u << 16u ) + u32( closeness * 255.0 + 0.5 ) );

			}
		`;

		this.fns.addLight = wgslTagFn/* wgsl */`
			fn addLight( cell: i32, light: vec3f ) -> void {

				// the most samples the sums below have room for
				if ( atomicAdd( &${ cells }[ cell ].samples, 1u ) >= ${ MAX_ADDED_SAMPLES }u ) {

					return;

				}

				let value = ${ quantizeLightFn }( light );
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
