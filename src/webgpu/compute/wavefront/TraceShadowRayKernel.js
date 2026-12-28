import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { storage, storageStruct, globalId } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { getShadowTransmittanceFn } from '../../nodes/medium.wgsl.js';
import { ifMedium } from '../../nodes/features.js';
import { rayDataStruct, queuedShadowRayStruct, shadowRayQueueStruct } from './structs.js';

// Traces the queued shadow rays and adds the light they let through to their paths. Uses an any-hit traversal without
// face culling that passes partially transparent surfaces and fog volume boundaries, accumulating the light they block.
export class TraceShadowRayKernel extends ComputeKernel {

	constructor( ) {

		const params = {

			shadowRayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), shadowRayQueueStruct ),
			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),

			globalId: globalId,
		};

		const raycastOutput = contextProxy( 'bvhData.fns.raycastFirstHit.outputType' );
		const raycastShadowFn = contextProxy( 'bvhData.fns.raycastShadow' );
		const getDirectLightFn = contextProxyFn( 'lightsInfo.getDirectLight' );

		const fn = wgslTagFn /* wgsl */`

			fn compute( globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };

				let index = globalId.x;
				if ( index >= atomicLoad( &${ params.shadowRayQueue }.length ) ) {

					return;

				}

				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let queuedRay: ${ queuedShadowRayStruct } = ${ params.shadowRayQueue }.rays[ index ];
				let ray = Ray( queuedRay.origin, queuedRay.direction, queuedRay.maxDist );
				var hitResult: ${ raycastOutput };
				let occluded = ${ raycastShadowFn }( ray, &hitResult );
				if ( occluded ) {

					return;

				}

				var mediumDepth = hitResult.fogDepth;
				${ ifMedium/* wgsl */`
					mediumDepth += queuedRay.mediumDepth;
				` }

				let transmittance = ${ getShadowTransmittanceFn }( mediumDepth, hitResult.occlusion );

				// MaterialKernel already advanced the bounce to the shadow ray's depth
				let bounce = rayDataStorage[ queuedRay.slot ].hit.bounce;
				let directLight = ${ getDirectLightFn }( queuedRay.light, transmittance, hitResult.skippedOcclusion, bounce );
				rayDataStorage[ queuedRay.slot ].resultColor += vec4f( directLight, 0.0 );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
