import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { contextProxy, wgslTagFn, wgslTagCode } from 'three-mesh-bvh/webgpu';
import { rayDataStruct } from './structs.js';

// Sorts the path slots by the material graph their hit runs, so MaterialKernel's neighboring threads run the same
// graph. A counting sort in three passes, as in Cycles, with a key per graph after key 0 for the slots that run none:
// "count" counts the slots per key, "offsets" turns the counts into each key's first position in the sorted list on
// a single thread, and "write" writes each slot's index at the next position of its key.
export class SortByMaterialKernel extends ComputeKernel {

	constructor( options = {} ) {

		const { pass = 'count' } = options;

		const params = {
			rayCount: uniform( 0, 'uint' ),
			keyCount: uniform( 1, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			materialSortOffsets: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toAtomic(),
			materialSortIndices: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ),

			globalId: globalId,
		};

		const objectsStorage = contextProxy( 'bvhData.storage.objects' );
		const materialsStorage = contextProxy( 'shadingModel.storage.materials' );

		const offsetsPass = wgslTagCode/* wgsl */`

			var position = 0u;
			for ( var key = 0u; key < keyCount; key ++ ) {

				let count = atomicLoad( &${ params.materialSortOffsets }[ key ] );
				atomicStore( &${ params.materialSortOffsets }[ key ], position );
				position += count;

			}

		`;

		const slotPass = wgslTagCode/* wgsl */`

			let rayDataStorage = &${ params.rayDataStorage };
			let index = globalId.x;
			if ( index >= rayCount ) {

				return;

			}

			var key = 0u;
			let objectIndex = rayDataStorage[ index ].hit.objectIndex;
			if ( objectIndex >= 0 && rayDataStorage[ index ].walkPending == 0u && rayDataStorage[ index ].fogScatter == 0u ) {

				let materialIndex = ${ objectsStorage }[ u32( objectIndex ) ].materialIndex;
				key = u32( ${ materialsStorage }[ materialIndex ].graphIndex + 1 );

			}

			${ pass === 'write' ? wgslTagCode/* wgsl */`

				let position = atomicAdd( &${ params.materialSortOffsets }[ key ], 1u );
				${ params.materialSortIndices }[ position ] = index;

			` : wgslTagCode/* wgsl */`

				atomicAdd( &${ params.materialSortOffsets }[ key ], 1u );

			` }

		`;

		const fn = wgslTagFn/* wgsl */`

			fn compute( rayCount: u32, keyCount: u32, globalId: vec3u ) -> void {

				${ pass === 'offsets' ? offsetsPass : slotPass }

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
