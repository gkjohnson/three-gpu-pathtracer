import { StorageBufferAttribute, StorageTexture, StructTypeNode } from 'three/webgpu';
import { storage, textureStore, globalId, localId, uniform } from 'three/tsl';
import { wgslTagFn, wgslTagCode } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { SAMPLE_COUNT_MASK, SAMPLE_DECLINED_FLAG, SAMPLE_DISPATCHED_FLAG } from '../constants.js';

// field order of the sample counter buffer, matching the struct below
export const SAMPLE_COUNTER_MIN = 0;
export const SAMPLE_COUNTER_MAX = 1;
export const SAMPLE_COUNTER_TOTAL_LO = 2;
export const SAMPLE_COUNTER_TOTAL_HI = 3;
export const SAMPLE_COUNTER_PIXEL_COUNT = 4;
export const SAMPLE_COUNTER_FINISHED_COUNT = 5;
export const SAMPLE_COUNTER_WAITING_COUNT = 6;
export const SAMPLE_COUNTER_LENGTH = 7;

export const U32_RANGE = 4294967296;

// Reduction target for the sample counts. The total outgrows 32 bits, so it is split across
// "totalLo" and "totalHi" and reassembled on read.
export const sampleCountersStruct = new StructTypeNode( {
	minSamples: { type: 'uint', atomic: true },
	maxSamples: { type: 'uint', atomic: true },
	totalLo: { type: 'uint', atomic: true },
	totalHi: { type: 'uint', atomic: true },
	pixelCount: { type: 'uint', atomic: true },
	finishedCount: { type: 'uint', atomic: true },
	waitingCount: { type: 'uint', atomic: true },
}, 'SampleCounters' );

// Clears the counters ahead of the tally. "minSamples" starts at the u32 max so the first
// "atomicMin" replaces it.
export class PrimeSampleCountersKernel extends ComputeKernel {

	constructor() {

		const params = {
			counters: storage( new StorageBufferAttribute( 1, 1 ), sampleCountersStruct ),
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute() -> void {

				atomicStore( &${ params.counters }[ 0 ].minSamples, 0xFFFFFFFFu );
				atomicStore( &${ params.counters }[ 0 ].maxSamples, 0u );
				atomicStore( &${ params.counters }[ 0 ].totalLo, 0u );
				atomicStore( &${ params.counters }[ 0 ].totalHi, 0u );
				atomicStore( &${ params.counters }[ 0 ].pixelCount, 0u );
				atomicStore( &${ params.counters }[ 0 ].finishedCount, 0u );
				atomicStore( &${ params.counters }[ 0 ].waitingCount, 0u );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

const workgroupVars = wgslTagCode/* wgsl */`
	var<workgroup> wgCounters: ${ sampleCountersStruct };
`;

// Add to a 64-bit sum stored in "totalLo" and "totalHi".
function atomicAdd64( counters, addLo, addHi = '0u' ) {

	// the sum overflowed if it came out smaller than the value already there, so carry
	// the wrap into "totalHi"
	return /* wgsl */ `
		let loAdd = ${ addLo };
		let previousLo = atomicAdd( &${ counters }.totalLo, loAdd );
		let hiAdd = ${ addHi } + select( 0u, 1u, previousLo + loAdd < previousLo );
		if ( hiAdd > 0u ) {

			atomicAdd( &${ counters }.totalHi, hiAdd );

		}`;

}

// Reduces the sample count target to a min, max, total and finished pixel count so the CPU reads back a few
// values instead of the whole texture.
export class TallySampleCountsKernel extends ComputeKernel {

	constructor() {

		const params = {
			globalId: globalId,
			localId: localId,
			maxSamples: uniform( 0, 'uint' ),
			counters: storage( new StorageBufferAttribute( 1, 1 ), sampleCountersStruct ),
			sampleCountTarget: textureStore( new StorageTexture( 1, 1 ) ).toReadOnly(),
		};

		const fn = wgslTagFn/* wgsl */ `
				${ [ workgroupVars ] }
				fn compute( globalId: vec3u, localId: vec3u, maxSamples: u32 ) -> void {

					let lid = localId.y * 16u + localId.x;
					if ( lid == 0u ) {

						// other counters start at zero
						atomicStore( &wgCounters.minSamples, 0xFFFFFFFFu );

					}
					workgroupBarrier();

					// threads outside the image still reach every barrier
					let targetDimensions = textureDimensions( ${ params.sampleCountTarget } );
					if ( globalId.x < targetDimensions.x && globalId.y < targetDimensions.y ) {

						// pixels without a camera ray aren't part of the image, so skip rather than count zero
						let combinedField = textureLoad( ${ params.sampleCountTarget }, globalId.xy ).r;
						if ( ( combinedField & ${ SAMPLE_DISPATCHED_FLAG }u ) == 0u ) {

							// it hasn't had a turn yet, unless the camera declined it
							if ( ( combinedField & ${ SAMPLE_DECLINED_FLAG }u ) == 0u ) {

								atomicAdd( &wgCounters.waitingCount, 1u );

							}

						} else {

							let samples = combinedField & ${ SAMPLE_COUNT_MASK }u;
							atomicMin( &wgCounters.minSamples, samples );
							atomicMax( &wgCounters.maxSamples, samples );
							atomicAdd( &wgCounters.pixelCount, 1u );
							if ( maxSamples != 0u && samples >= maxSamples ) {

								atomicAdd( &wgCounters.finishedCount, 1u );

							}
							${ atomicAdd64( 'wgCounters', 'samples' ) }

						}

					}

					workgroupBarrier();
					if ( lid == 0u ) {

						let counters = &${ params.counters }[ 0 ];
						let waiting = atomicLoad( &wgCounters.waitingCount );
						if ( waiting > 0u ) {

							atomicAdd( &counters.waitingCount, waiting );

						}
						let pixels = atomicLoad( &wgCounters.pixelCount );
						if ( pixels > 0u ) {

							atomicMin( &counters.minSamples, atomicLoad( &wgCounters.minSamples ) );
							atomicMax( &counters.maxSamples, atomicLoad( &wgCounters.maxSamples ) );
							atomicAdd( &counters.pixelCount, pixels );
							let finished = atomicLoad( &wgCounters.finishedCount );
							if ( finished > 0u ) {

								atomicAdd( &counters.finishedCount, finished );

							}
							${ atomicAdd64( 'counters', 'atomicLoad( &wgCounters.totalLo )', 'atomicLoad( &wgCounters.totalHi )' ) }

						}

					}

				}`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
