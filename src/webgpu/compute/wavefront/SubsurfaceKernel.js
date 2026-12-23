import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { storage, storageStruct, uniform, globalId } from 'three/tsl';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rngInit, rngNextBounce } from '../../nodes/random.wgsl.js';
import { walkMediumStepFn, MEDIUM_WALK_SURFACE, MEDIUM_WALK_TERMINATED } from '../../nodes/medium.wgsl.js';
import { rayDataStruct, intersectionResultStruct, mediumQueueStruct } from './structs.js';
import {
	FLAG_WALK_PENDING,
	FLAG_MEDIUM_SCATTERED,
	FLAG_FULLY_TRANSMISSIVE,
	setFlagFn,
	getFogBouncesFn,
	getSubsurfaceBouncesFn,
	packMediumBounceCountsFn,
	getRandomDepthFn,
} from './pathState.wgsl.js';

// Random walks through scattering media, as in Cycles' subsurface kernel but capped per pass. A walk that
// reaches a surface hands its hit to LogicKernel like a traced ray, one that doesn't resumes next pass. The
// walk's weight goes into the staged scatter color.
export class SubsurfaceKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),
			maxSubsurfaceBounces: uniform( 256, 'uint' ),
			stepsPerPass: uniform( 16, 'uint' ),
			rayCount: uniform( 0, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			mediumQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), mediumQueueStruct ),
			rayIntersectionsStorage: storage( new StorageBufferAttribute( 1, 1 ), intersectionResultStruct ),

			globalId: globalId,
		};

		const raycastOutput = contextProxy( 'bvhData.fns.raycastFirstHit.outputType' );

		const fn = wgslTagFn/* wgsl */`

			fn compute( globalSeed: u32, maxSubsurfaceBounces: u32, stepsPerPass: u32, rayCount: u32, globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };
				let rayIntersectionsStorage = &${ params.rayIntersectionsStorage };

				if ( globalId.x >= atomicLoad( &${ params.mediumQueue }.length ) ) {

					return;

				}

				let index = ${ params.mediumQueue }.slots[ globalId.x ];
				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let input = ${ params.rayDataStorage }[ index ];
				let medium = input.medium;

				let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
				${ rngInit }( globalSeed, indexUV, input.sampleIndex, ${ getRandomDepthFn }( input.hit.bounce, input.bounceCounts, input.mediumBounceCounts ) );

				var ray = Ray( input.origin, input.direction, 0.0 );
				var hitResult: ${ raycastOutput };
				var weight = input.scatterColor;
				var subsurfaceBounces = ${ getSubsurfaceBouncesFn }( input.mediumBounceCounts );
				var hasScattered = false;
				var isFinished = false;
				var isTerminated = false;

				for ( var i = 0u; i < stepsPerPass; i ++ ) {

					var stepWeight = vec3f( 0.0 );
					let walkStep = ${ walkMediumStepFn }(
						medium, input.throughputColor * weight / input.scatterPdf, maxSubsurfaceBounces,
						&ray, &hitResult, &stepWeight, &subsurfaceBounces,
					);
					weight *= stepWeight;

					if ( walkStep == ${ MEDIUM_WALK_SURFACE }u ) {

						// The hit fills the ray results from the back, by the walk's medium queue position, while the
						// traced rays fill them from the front. A path slot walking a medium queued no ray this round,
						// so the two ranges never exceed the slot count or overlap
						let resultIndex = rayCount - 1u - globalId.x;
						rayIntersectionsStorage[ resultIndex ].barycoord = hitResult.barycoord;
						// a walk that leaves without hitting anything is a miss, as in the trace kernel
						rayIntersectionsStorage[ resultIndex ].objectIndex = select( - 1, i32( hitResult.objectIndex ), hitResult.didHit );
						rayIntersectionsStorage[ resultIndex ].position = ray.origin + ray.direction * hitResult.dist;
						rayIntersectionsStorage[ resultIndex ].dist = hitResult.dist;
						rayIntersectionsStorage[ resultIndex ].normal = hitResult.normal.xyz;
						rayIntersectionsStorage[ resultIndex ].side = hitResult.side;
						rayIntersectionsStorage[ resultIndex ].indices = hitResult.indices;
						rayDataStorage[ index ].rayIntersectionIndex = i32( resultIndex );

						isFinished = true;
						break;

					} else if ( walkStep == ${ MEDIUM_WALK_TERMINATED }u ) {

						isTerminated = true;
						break;

					}

					hasScattered = true;
					${ rngNextBounce }();

				}

				// a zeroed pdf terminates the path in LogicKernel
				rayDataStorage[ index ].scatterColor = weight;
				rayDataStorage[ index ].scatterPdf = select( input.scatterPdf, 0.0, isTerminated );
				rayDataStorage[ index ].origin = ray.origin;
				rayDataStorage[ index ].direction = ray.direction;
				let fogBounces = ${ getFogBouncesFn }( input.mediumBounceCounts );
				rayDataStorage[ index ].mediumBounceCounts = ${ packMediumBounceCountsFn }( fogBounces, subsurfaceBounces );

				var flags = ${ setFlagFn }( input.flags, ${ FLAG_WALK_PENDING }u, ! ( isFinished || isTerminated ) );
				if ( hasScattered ) {

					flags = ${ setFlagFn }( flags, ${ FLAG_MEDIUM_SCATTERED }u, true );
					flags = ${ setFlagFn }( flags, ${ FLAG_FULLY_TRANSMISSIVE }u, false );

				}

				rayDataStorage[ index ].flags = flags;

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
