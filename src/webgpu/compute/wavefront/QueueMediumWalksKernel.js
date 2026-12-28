import { StorageBufferAttribute } from 'three/webgpu';
import { storage, storageStruct, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ifFeature } from '../../nodes/features.js';
import { rayDataStruct, mediumQueueStruct, slotListsStruct, SLOT_LIST_COUNT, SHADE_LIST } from './structs.js';

// Gathers the path slots walking a medium for SubsurfaceKernel's dispatch. Separate from MaterialKernel, which
// is at its storage buffer limit.
export class QueueMediumWalksKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			mediumQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), mediumQueueStruct ),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),

			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`

			fn compute( globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };
				let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;

				// past the end of the shade list
				if ( globalId.x >= atomicLoad( &${ params.slotLists }.shadeLength ) ) {

					return;

				}

				let index = ${ params.slotLists }.slots[ ${ SHADE_LIST }u * listStride + globalId.x ];
				${ ifFeature( 'SUBSURFACE' )/* wgsl */`
					if ( rayDataStorage[ index ].walkPending != 0u && rayDataStorage[ index ].hit.objectIndex >= 0 ) {

						let queueIndex = atomicAdd( &${ params.mediumQueue }.length, 1u );
						${ params.mediumQueue }.slots[ queueIndex ] = index;

					}
				` }

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
