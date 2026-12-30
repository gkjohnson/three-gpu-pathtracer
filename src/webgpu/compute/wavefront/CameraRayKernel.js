import { Vector2 } from 'three';
import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { createSampleCountTarget } from '../targets.js';
import { uniform, storage, storageStruct, textureStore, globalId } from 'three/tsl';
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

// Starts a new path in each slot whose path has ended: pops a pixel from the queue, writes a fresh camera ray with
// the medium it starts in, and queues it to be traced, in fog up to a sampled scatter distance. Subsurface volumes
// aren't on the stack, so a camera inside one sees its walls, as in Cycles.
export class CameraRayKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),
			targetDimensions: uniform( new Vector2() ),
			rayCount: uniform( 0, 'uint' ),

			// whether this is the first pass after a reset
			firstPass: uniform( 0, 'uint' ),

			// whether every pixel has its own slot, which samples it again and again without the pixel queue
			slotPerPixel: uniform( 0, 'uint' ),

			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadWrite(),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			pixelQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), pixelQueueStruct ),
			rayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),

			globalId: globalId,
		};

		const getCameraRayFn = contextProxyFn( 'camera.getCameraRay' );
		const maxSamples = contextProxy( 'maxSamples' );
		const cameraInVolume = contextProxy( 'cameraInVolume' );

		const fn = wgslTagFn/* wgsl */`

			fn compute(
				globalSeed: u32,
				targetDimensions: vec2u,
				rayCount: u32,
				firstPass: u32,
				slotPerPixel: u32,

				globalId: vec3u
			) -> void {

				let rayDataStorage = &${ params.rayDataStorage };

				// bound by "rayCount" rather than the pool length. The dispatch rounds up to the
				// workgroup size and those extra slots hold a zeroed pixel index
				let index = globalId.x;
				if ( index >= rayCount ) {

					return;

				}

				var pixelIndex = 0u;
				var indexUV = vec2u( 0u );
				var samples = 0u;
				var ray: ${ rayStruct };
				var hasPixel = false;
				if ( firstPass != 0u ) {

					// start on the pixel at the slot's index, which has no samples yet
					indexUV = vec2u( index % targetDimensions.x, index / targetDimensions.x );
					pixelIndex = ( indexUV.x << 16 ) | indexUV.y;

					${ rngInit }( globalSeed, indexUV, samples, 0 );
					hasPixel = ${ getCameraRayFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &ray );

					// a pixel the camera declines counts as finished, as below
					if ( ! hasPixel && ${ maxSamples } != 0u ) {

						textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ${ maxSamples } ) );

					}

				} else if ( rayDataStorage[ index ].pixelIndex != ${ NO_PIXEL }u ) {

					// the slot's path hasn't ended
					return;

				} else {

					// take the slot's own pixel, or pop from the front of the queue, then the back, until a pixel takes a sample
					let frontCount = atomicLoad( &${ params.pixelQueue }.frontCount );
					let backCount = atomicLoad( &${ params.pixelQueue }.backCount );
					let attempts = select( ${ PIXEL_QUEUE_POP_ATTEMPTS }u, 1u, slotPerPixel != 0u );
					for ( var attempt = 0u; attempt < attempts; attempt ++ ) {

						if ( slotPerPixel != 0u ) {

							indexUV = vec2u( index % targetDimensions.x, index / targetDimensions.x );
							pixelIndex = ( indexUV.x << 16 ) | indexUV.y;

						} else {

							var queueIndex = atomicAdd( &${ params.pixelQueue }.frontCursor, 1u );
							if ( queueIndex >= frontCount ) {

								let backIndex = atomicAdd( &${ params.pixelQueue }.backCursor, 1u );
								if ( backIndex >= backCount ) {

									break;

								}

								queueIndex = arrayLength( &${ params.pixelQueue }.pixels ) - 1u - backIndex;

							}

							pixelIndex = ${ params.pixelQueue }.pixels[ queueIndex ];
							indexUV = vec2u( pixelIndex >> 16, pixelIndex & 0xFFFF );

						}

						// skip the pixel if another slot took it from the queue before the pool grew
						let combinedField = textureLoad( ${ params.sampleCountTarget }, indexUV ).r;
						if ( slotPerPixel != 0u && ( combinedField & ${ SAMPLE_ACTIVE_FLAG }u ) != 0u ) {

							break;

						}

						// skip the pixel if it has hit the sample limit
						samples = ( ${ SAMPLE_COUNT_MASK }u & combinedField );
						if ( ${ maxSamples } != 0u && samples >= ${ maxSamples } ) {

							continue;

						}

						${ rngInit }( globalSeed, indexUV, samples, 0 );

						if ( ${ getCameraRayFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &ray ) ) {

							hasPixel = true;
							break;

						}

						// the camera declined the pixel. With a sample cap the pixel counts as finished, since it
						// will never take a sample
						// TODO: use the flag rather than a fake sample count for that, and let the camera say whether a pixel is
						// declined for good or only for this sample
						let declinedSamples = select( samples, ${ maxSamples }, ${ maxSamples } != 0u );
						textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ( combinedField & ~${ SAMPLE_COUNT_MASK }u ) | ${ SAMPLE_DECLINED_FLAG }u | declinedSamples ) );

					}

				}

				// nothing to sample this round, so the slot is idle
				if ( ! hasPixel ) {

					rayDataStorage[ index ].pixelIndex = ${ NO_PIXEL }u;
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

				let rayIndex = atomicAdd( &${ params.rayQueue }.length, 1u );
				${ params.rayQueue }.rays[ rayIndex ] = queuedRay;
				record.rayIntersectionIndex = i32( rayIndex );

				// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
				${ params.rayDataStorage }[ index ] = record;

				// add the slot to the traced list
				let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;
				let tracedIndex = atomicAdd( &${ params.slotLists }.tracedLength, 1u );
				${ params.slotLists }.slots[ ${ TRACED_LIST }u * listStride + tracedIndex ] = index;

				// write the active params & dispatched flag
				textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ${ SAMPLE_ACTIVE_FLAG }u | ${ SAMPLE_DISPATCHED_FLAG }u | samples ) );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
