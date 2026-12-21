import { IndirectStorageBufferAttribute, StorageBufferAttribute } from 'three/webgpu';
import { storage, storageStruct, uniform } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { slotListsStruct } from './structs.js';

// Decides whether CameraRayKernel runs this pass: once "minFreeSlots" slots are free it dispatches over all "rayCount"
// slots and the count restarts, otherwise it dispatches nothing, so new paths start together, as in Cycles.
export class SpawnPathsKernel extends ComputeKernel {

	constructor( workgroupSize = 64 ) {

		const params = {
			rayCount: uniform( 0, 'uint' ),
			minFreeSlots: uniform( 0, 'uint' ),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),
			outputDispatch: storage( new IndirectStorageBufferAttribute( 3, 1 ), 'u32' ).setName( 'outputDispatch' ),
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( rayCount: u32, minFreeSlots: u32 ) -> void {

				let outputDispatch = &${ params.outputDispatch };

				var count = 0u;
				if ( atomicLoad( &${ params.slotLists }.freeCount ) >= minFreeSlots ) {

					count = rayCount;
					atomicStore( &${ params.slotLists }.freeCount, 0u );

				}

				outputDispatch[ 0 ] = ( count + ${ workgroupSize - 1 }u ) / ${ workgroupSize }u;
				outputDispatch[ 1 ] = 1u;
				outputDispatch[ 2 ] = 1u;

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
