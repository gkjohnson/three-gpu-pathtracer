import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { rngInit, rand2, RNG_INDEX_MEDIUM_DISTANCE } from '../../nodes/random.wgsl.js';
import { getCombinedMediumFn, getEmptyMediumStackFn, getMediumStackAtPointFn, sampleFogDistanceFn } from '../../nodes/medium.wgsl.js';
import { rayDataStruct, traceQueuedRayStruct, RAY_QUEUE_LENGTH } from './structs.js';
import { ifFeature } from '../../nodes/features.js';

// Sets the medium of the camera rays CameraRayKernel spawned from the volumes around their origin, then queues
// each ray to be traced, in fog up to a sampled scatter distance. Subsurface volumes aren't on the stack, so a camera
// inside one sees its walls, as in Cycles.
export class CameraMediumKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),
			rayCount: uniform( 0, 'uint' ),

			// whether camera rays may start inside a volume
			cameraInVolume: uniform( 1, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			rayQueue: storage( new StorageBufferAttribute( 1, 1 ), traceQueuedRayStruct ),
			queueCounters: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toAtomic(),

			globalId: globalId,
		};

		const setTraceTimeFn = contextProxyFn( 'bvhData.fns.setTraceTime' );

		const fn = wgslTagFn/* wgsl */`

			fn compute( globalSeed: u32, rayCount: u32, cameraInVolume: u32, globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };
				let rayQueue = &${ params.rayQueue };
				let queueCounters = &${ params.queueCounters };

				let index = globalId.x;
				if ( index >= rayCount ) {

					return;

				}

				// only camera rays spawned this round. Whole structs are read from the buffer, not the pointer alias,
				// which Safari fails to compile
				let input = ${ params.rayDataStorage }[ index ];
				if ( input.hit.objectIndex >= 0 || input.rayIntersectionIndex < 0 ) {

					return;

				}

				${ ifFeature( 'MOTION' )/* wgsl */`${ setTraceTimeFn }( input.time );` }

				// the medium the camera ray starts in
				var cameraStack = ${ getEmptyMediumStackFn }();
				if ( cameraInVolume != 0u ) {

					cameraStack = ${ getMediumStackAtPointFn }( input.origin );

				}

				// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
				let medium = ${ getCombinedMediumFn }( cameraStack );
				${ params.rayDataStorage }[ index ].medium = medium;

				let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
				${ rngInit }( globalSeed, indexUV, input.sampleIndex, 0u );
				var scatterDist = 0.0;
				${ ifFeature( 'FOG' )/* wgsl */`
					scatterDist = ${ sampleFogDistanceFn }( medium, input.throughputColor, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DISTANCE } ) );
				` }
				rayDataStorage[ index ].scatterDist = scatterDist;

				let rayIndex = atomicAdd( &queueCounters[ ${ RAY_QUEUE_LENGTH }u ], 1u );
				rayQueue[ rayIndex ].origin = input.origin;
				rayQueue[ rayIndex ].direction = input.direction;
				rayQueue[ rayIndex ].pixelIndex = input.pixelIndex;
				rayQueue[ rayIndex ].rngIndex = 0u;
				rayQueue[ rayIndex ].sampleIndex = input.sampleIndex;
				${ ifFeature( 'MOTION' )/* wgsl */`rayQueue[ rayIndex ].time = input.time;` }
				rayQueue[ rayIndex ].maxDist = select( input.maxDist, select( scatterDist, min( input.maxDist, scatterDist ), input.maxDist > 0.0 ), scatterDist > 0.0 );
				rayDataStorage[ index ].rayIntersectionIndex = i32( rayIndex );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
