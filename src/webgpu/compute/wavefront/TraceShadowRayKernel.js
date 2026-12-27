import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { storage, storageStruct, globalId } from 'three/tsl';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { getShadowTransmittanceFn } from '../../nodes/medium.wgsl.js';
import { ifMedium } from '../../nodes/features.js';
import { queuedShadowRayStruct, shadowTraceResultStruct, shadowRayQueueStruct } from './structs.js';

// Pure BVH traversal over the queued shadow rays. Uses an any-hit traversal without face culling that
// passes partially transparent surfaces and fog volume boundaries, accumulating the light they block.
export class TraceShadowRayKernel extends ComputeKernel {

	constructor( ) {

		const params = {

			shadowRayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), shadowRayQueueStruct ),
			shadowRayIntersectionsStorage: storage( new StorageBufferAttribute( 1, 1 ), shadowTraceResultStruct ),

			globalId: globalId,
		};

		const raycastOutput = contextProxy( 'bvhData.fns.raycastFirstHit.outputType' );
		const raycastShadowFn = contextProxy( 'bvhData.fns.raycastShadow' );

		const fn = wgslTagFn /* wgsl */`

			fn compute( globalId: vec3u ) -> void {

				let shadowRayIntersectionsStorage = &${ params.shadowRayIntersectionsStorage };

				let index = globalId.x;
				if ( index >= atomicLoad( &${ params.shadowRayQueue }.length ) ) {

					return;

				}

				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let queuedRay: ${ queuedShadowRayStruct } = ${ params.shadowRayQueue }.rays[ index ];
				let ray = Ray( queuedRay.origin, queuedRay.direction, queuedRay.maxDist );
				var hitResult: ${ raycastOutput };
				let occluded = ${ raycastShadowFn }( ray, &hitResult );
				shadowRayIntersectionsStorage[ index ].objectIndex = select( - 1, i32( hitResult.objectIndex ), occluded );
				shadowRayIntersectionsStorage[ index ].skippedOcclusion = hitResult.skippedOcclusion;

				var mediumDepth = hitResult.fogDepth;
				${ ifMedium/* wgsl */`
					mediumDepth += queuedRay.mediumDepth;
				` }
				shadowRayIntersectionsStorage[ index ].transmittance = ${ getShadowTransmittanceFn }( mediumDepth, hitResult.occlusion );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
