import { Vector2 } from 'three';
import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { createSampleCountTarget } from '../targets.js';
import { uniform, storage, storageStruct, textureStore, globalId, localId, wgsl } from 'three/tsl';
import { contextProxy, contextProxyFn, rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import {
	rngInit, rand1, rand2, RNG_INDEX_RAY_JITTER, RNG_INDEX_DISPERSION_WAVELENGTH, RNG_INDEX_MEDIUM_DISTANCE,
} from '../../nodes/random.wgsl.js';
import {
	rayDataStruct, traceQueuedRayStruct, rayQueueStruct, pixelQueueStruct, slotListsStruct,
	NO_PIXEL, SLOT_LIST_COUNT, TRACED_LIST,
} from './structs.js';
import { getCombinedMediumFn, getEmptyMediumStackFn, getMediumStackAtPointFn, sampleFogDistanceFn } from '../../nodes/medium.wgsl.js';
import { SAMPLE_ACTIVE_FLAG, SAMPLE_COUNT_MASK, SAMPLE_DECLINED_FLAG, SAMPLE_DISPATCHED_FLAG } from '../../constants.js';
import { sampleDispersionWavelengthFunc } from '../../nodes/material.wgsl.js';
import { ifFeature, ifMedium } from '../../nodes/features.js';

// queue entries a free slot tries before waiting for the next round
const PIXEL_QUEUE_POP_ATTEMPTS = 4;

// shared by the workgroup so one thread can claim a batch of queue entries and ray slots for the others
const workgroupVars = wgsl( /* wgsl */`
	var<workgroup> queueCounts: vec2u; // frontCount, backCount
	var<workgroup> wantCount: atomic<u32>;
	var<workgroup> claim: vec4u; // frontBase, frontGot, backBase, totalGot
	var<workgroup> spawnCount: atomic<u32>;
	var<workgroup> spawnBases: vec2u; // rayBase, tracedBase
` );

// Starts a new path in each slot whose path has ended: pops a pixel from the queue, writes a fresh camera ray with
// the medium it starts in, and queues it to be traced, in fog up to a sampled scatter distance. Subsurface volumes
// aren't on the stack, so a camera inside one sees its walls, as in Cycles.
//
// Queue pops and ray/slot-list appends are coalesced per workgroup: participating threads count themselves in
// workgroup memory, thread 0 claims one contiguous range from the global queue counters, and each thread takes
// its offset in that range.
export class CameraRayKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),
			targetDimensions: uniform( new Vector2() ),
			rayCount: uniform( 0, 'uint' ),

			// whether this is the first pass after a reset
			firstPass: uniform( 0, 'uint' ),

			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadWrite(),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			pixelQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), pixelQueueStruct ),
			rayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),

			globalId: globalId,
			localId: localId,
		};

		const getCameraRayFn = contextProxyFn( 'camera.getCameraRay' );
		const maxSamples = contextProxy( 'maxSamples' );
		const cameraInVolume = contextProxy( 'cameraInVolume' );

		const fn = wgslTagFn/* wgsl */`
			${ [ workgroupVars ] }
			fn compute(
				globalSeed: u32,
				targetDimensions: vec2u,
				rayCount: u32,
				firstPass: u32,

				globalId: vec3u,
				localId: vec3u
			) -> void {

				// bound by "rayCount" rather than the pool length. The dispatch rounds up to the
				// workgroup size and those extra slots hold a zeroed pixel index. Threads past the
				// end stay in the workgroup so they reach every barrier
				let index = globalId.x;
				let lid = localId.x;
				let inBounds = index < rayCount;

				var pixelIndex = 0u;
				var indexUV = vec2u( 0u );
				var samples = 0u;
				var ray: ${ rayStruct };
				var hasPixel = false;
				if ( firstPass != 0u ) {

					if ( inBounds ) {

						// start on the pixel at the slot's index, which has no samples yet
						indexUV = vec2u( index % targetDimensions.x, index / targetDimensions.x );
						pixelIndex = ( indexUV.x << 16 ) | indexUV.y;

						${ rngInit }( globalSeed, indexUV, samples, 0 );
						hasPixel = ${ getCameraRayFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &ray );

					}

				} else {

					// the slot's path has ended when it has no pixel
					var needsPixel = inBounds && ${ params.rayDataStorage }[ index ].pixelIndex == ${ NO_PIXEL }u;

					if ( lid == 0u ) {

						queueCounts.x = atomicLoad( &${ params.pixelQueue }.frontCount );
						queueCounts.y = atomicLoad( &${ params.pixelQueue }.backCount );

					}

					let counts = workgroupUniformLoad( &queueCounts );
					let frontCount = counts.x;
					let backCount = counts.y;

					// pop from the front of the queue, then the back, until a pixel takes a sample
					for ( var attempt = 0u; attempt < ${ PIXEL_QUEUE_POP_ATTEMPTS }u; attempt ++ ) {

						if ( lid == 0u ) {

							atomicStore( &wantCount, 0u );

						}

						workgroupBarrier();

						var localSlot = 0u;
						if ( needsPixel ) {

							localSlot = atomicAdd( &wantCount, 1u );

						}

						workgroupBarrier();

						if ( lid == 0u ) {

							let wanted = atomicLoad( &wantCount );
							claim = vec4u();

							if ( wanted > 0u && frontCount > 0u ) {

								claim.x = atomicAdd( &${ params.pixelQueue }.frontCursor, wanted );
								claim.y = select( 0u, min( wanted, frontCount - claim.x ), claim.x < frontCount );
								claim.w = claim.y;

							}

							let remaining = wanted - claim.y;
							if ( remaining > 0u && backCount > 0u ) {

								claim.z = atomicAdd( &${ params.pixelQueue }.backCursor, remaining );
								claim.w += select( 0u, min( remaining, backCount - claim.z ), claim.z < backCount );

							}

						}

						let batch = workgroupUniformLoad( &claim );
						if ( batch.w == 0u ) {

							break;

						}

						// drop threads whose slot fell past what was left in the queue
						needsPixel = needsPixel && localSlot < batch.w;
						if ( needsPixel ) {

							var queueIndex = batch.x + localSlot;
							if ( localSlot >= batch.y ) {

								queueIndex = arrayLength( &${ params.pixelQueue }.pixels ) - 1u - ( batch.z + localSlot - batch.y );

							}

							pixelIndex = ${ params.pixelQueue }.pixels[ queueIndex ];
							indexUV = vec2u( pixelIndex >> 16, pixelIndex & 0xFFFF );

							// skip the pixel if it has hit the sample limit
							let combinedField = textureLoad( ${ params.sampleCountTarget }, indexUV ).r;
							samples = ( ${ SAMPLE_COUNT_MASK }u & combinedField );
							if ( ${ maxSamples } == 0u || samples < ${ maxSamples } ) {

								${ rngInit }( globalSeed, indexUV, samples, 0 );
								if ( ${ getCameraRayFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &ray ) ) {

									hasPixel = true;
									needsPixel = false;

								} else {

									// the camera declined the pixel. With a sample cap the pixel counts as finished, since it
									// will never take a sample
									// TODO: use the flag rather than a fake sample count for that, and let the camera say whether a pixel is
									// declined for good or only for this sample
									let declinedSamples = select( samples, ${ maxSamples }, ${ maxSamples } != 0u );
									textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ( combinedField & ~${ SAMPLE_COUNT_MASK }u ) | ${ SAMPLE_DECLINED_FLAG }u | declinedSamples ) );

								}

							}

						}

					}

				}

				// reserve one contiguous range of the ray queue and the traced list for this workgroup
				var localSpawn = 0u;
				if ( hasPixel ) {

					localSpawn = atomicAdd( &spawnCount, 1u );

				}

				workgroupBarrier();

				if ( lid == 0u ) {

					let spawnTotal = atomicLoad( &spawnCount );
					if ( spawnTotal > 0u ) {

						spawnBases.x = atomicAdd( &${ params.rayQueue }.length, spawnTotal );
						spawnBases.y = atomicAdd( &${ params.slotLists }.tracedLength, spawnTotal );

					}

				}

				let bases = workgroupUniformLoad( &spawnBases );

				// nothing to sample this round, so the slot is idle. A slot that was already idle
				// still holds NO_PIXEL, so only the first pass has to write it
				if ( ! hasPixel ) {

					if ( inBounds && firstPass != 0u ) {

						${ params.rayDataStorage }[ index ].pixelIndex = ${ NO_PIXEL }u;

					}

					return;

				}

				ray.direction = normalize( ray.direction );

				// the new path's record, built locally and written with one store rather than a write per field. Fields not
				// set here start at zero
				var record: ${ rayDataStruct };
				record.origin = ray.origin;
				record.direction = ray.direction;
				record.pixelIndex = pixelIndex;
				record.sampleIndex = samples;
				record.throughputColor = vec3f( 1.0 );
				record.resultColor = vec4f( 0.0, 0.0, 0.0, 1.0 );
				record.minPdf = 1.0;
				record.isCameraPath = 1u;
				record.maxDist = ray.maxDist;
				${ ifFeature( 'TRANSMISSION' )/* wgsl */`
					record.dispersionWavelength = - ${ sampleDispersionWavelengthFunc }( ${ rand1 }( ${ RNG_INDEX_DISPERSION_WAVELENGTH } ) );
				` }

				// the medium the camera ray starts in
				${ ifMedium/* wgsl */`
					var cameraStack = ${ getEmptyMediumStackFn }();
					if ( ${ cameraInVolume } != 0u ) {

						cameraStack = ${ getMediumStackAtPointFn }( ray.origin );

					}

					record.medium = ${ getCombinedMediumFn }( cameraStack );
				` }

				${ rngInit }( globalSeed, indexUV, samples, 0u );

				var scatterDist = 0.0;
				${ ifFeature( 'FOG' )/* wgsl */`
					scatterDist = ${ sampleFogDistanceFn }( record.medium, record.throughputColor, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DISTANCE } ) );
					record.scatterDist = scatterDist;
				` }

				// queue the ray to be traced, in fog up to the scatter distance, as a whole struct like MaterialKernel
				var queuedRay: ${ traceQueuedRayStruct };
				queuedRay.origin = ray.origin;
				queuedRay.direction = ray.direction;
				queuedRay.isCameraPath = record.isCameraPath;
				queuedRay.maxDist = select( ray.maxDist, select( scatterDist, min( ray.maxDist, scatterDist ), ray.maxDist > 0.0 ), scatterDist > 0.0 );

				let rayIndex = bases.x + localSpawn;
				${ params.rayQueue }.rays[ rayIndex ] = queuedRay;
				record.rayIntersectionIndex = i32( rayIndex );

				// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
				${ params.rayDataStorage }[ index ] = record;

				// add the slot to the traced list
				let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;
				let tracedIndex = bases.y + localSpawn;
				${ params.slotLists }.slots[ ${ TRACED_LIST }u * listStride + tracedIndex ] = index;

				// write the active params & dispatched flag
				textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ${ SAMPLE_ACTIVE_FLAG }u | ${ SAMPLE_DISPATCHED_FLAG }u | samples ) );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
