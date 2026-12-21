import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { storage, storageStruct, uniform, globalId } from 'three/tsl';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rngInit } from '../../nodes/random.wgsl.js';
import { traceQueuedRayStruct, intersectionResultStruct, rayQueueStruct } from './structs.js';

// Pure BVH traversal over the queued bounce rays: one thread per queued ray, writing a compact
// intersection result at the ray's queue index for LogicKernel to consume next frame.
export class TraceRayKernel extends ComputeKernel {

	constructor( ) {

		const params = {

			globalSeed: uniform( 0, 'uint' ),
			rayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
			rayIntersectionsStorage: storage( new StorageBufferAttribute( 1, 1 ), intersectionResultStruct ),

			globalId: globalId,
		};

		const raycastOutput = contextProxy( 'bvhData.fns.raycastFirstHit.outputType' );
		const raycastFirstHitFn = contextProxy( 'bvhData.fns.raycastFirstHit' );

		const fn = wgslTagFn /* wgsl */`

			fn compute( globalSeed: u32, globalId: vec3u ) -> void {

				${ [ traceQueuedRayStruct ] }
				let rayIntersectionsStorage = &${ params.rayIntersectionsStorage };

				let index = globalId.x;
				if ( index >= atomicLoad( &${ params.rayQueue }.length ) ) {

					return;

				}

				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let queuedRay = ${ params.rayQueue }.rays[ index ];
				let indexUV = vec2u( queuedRay.pixelIndex >> 16, queuedRay.pixelIndex & 0xFFFF );
				${ rngInit }( globalSeed, indexUV, queuedRay.sampleIndex, queuedRay.rngIndex );

				let ray = Ray( queuedRay.origin, queuedRay.direction, queuedRay.maxDist );
				var hitResult: ${ raycastOutput };
				if ( ${ raycastFirstHitFn }( ray, &hitResult ) ) {

					rayIntersectionsStorage[ index ].barycoord = hitResult.barycoord;
					rayIntersectionsStorage[ index ].objectIndex = i32( hitResult.objectIndex );
					rayIntersectionsStorage[ index ].position = ray.origin + ray.direction * hitResult.dist;
					rayIntersectionsStorage[ index ].dist = hitResult.dist;
					rayIntersectionsStorage[ index ].normal = hitResult.normal.xyz;
					rayIntersectionsStorage[ index ].side = hitResult.side;
					rayIntersectionsStorage[ index ].indices = hitResult.indices;

				} else {

					rayIntersectionsStorage[ index ].objectIndex = - 1;

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
