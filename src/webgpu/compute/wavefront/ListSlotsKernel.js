import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rayDataStruct, slotListsStruct, NO_PIXEL, SLOT_LIST_COUNT, SHADE_LIST } from './structs.js';

// Fills the shade list with the live slots after a pool resize, and counts the idle ones as free
export class ListSlotsKernel extends ComputeKernel {

	constructor() {

		const params = {
			rayCount: uniform( 0, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),

			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( rayCount: u32, globalId: vec3u ) -> void {

				let index = globalId.x;
				if ( index >= rayCount ) {

					return;

				}

				if ( ${ params.rayDataStorage }[ index ].pixelIndex == ${ NO_PIXEL }u ) {

					atomicAdd( &${ params.slotLists }.freeCount, 1u );
					return;

				}

				let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;
				let shadeIndex = atomicAdd( &${ params.slotLists }.shadeLength, 1u );
				${ params.slotLists }.slots[ ${ SHADE_LIST }u * listStride + shadeIndex ] = index;

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
