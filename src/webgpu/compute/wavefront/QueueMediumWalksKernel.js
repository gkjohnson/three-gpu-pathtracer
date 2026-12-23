import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rayDataStruct, mediumQueueStruct } from './structs.js';
import { FLAG_WALK_PENDING, hasFlagFn } from './pathState.wgsl.js';

// Gathers the path slots walking a medium for SubsurfaceKernel's dispatch. Separate from MaterialKernel, which
// is at its storage buffer limit.
export class QueueMediumWalksKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			rayCount: uniform( 0, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			mediumQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), mediumQueueStruct ),

			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`

			fn compute( rayCount: u32, globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };

				let index = globalId.x;
				if ( index >= rayCount ) {

					return;

				}

				let walkPending = ${ hasFlagFn }( rayDataStorage[ index ].flags, ${ FLAG_WALK_PENDING }u );
				if ( walkPending && rayDataStorage[ index ].hit.objectIndex >= 0 ) {

					let queueIndex = atomicAdd( &${ params.mediumQueue }.length, 1u );
					${ params.mediumQueue }.slots[ queueIndex ] = index;

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
