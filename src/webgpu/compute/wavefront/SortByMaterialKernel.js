import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rayDataStruct, MATERIAL_SORT_KEYS, MATERIAL_SORT_COUNTS, MATERIAL_SORT_CURSORS, MATERIAL_SORT_INDICES } from './structs.js';

// Sorts the path slots by the material graph their hit runs, so MaterialKernel's neighboring threads run the same
// graph. A counting sort in two passes, as in Cycles: the first counts the slots per key, then "writeIndices" writes
// each slot's index after the slots of the lower keys.
export class SortByMaterialKernel extends ComputeKernel {

	constructor( options = {} ) {

		const { writeIndices = false } = options;

		const params = {
			rayCount: uniform( 0, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			materialSortStorage: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toAtomic(),

			globalId: globalId,
		};

		const objectsStorage = contextProxy( 'bvhData.storage.objects' );
		const materialsStorage = contextProxy( 'shadingModel.storage.materials' );

		const fn = wgslTagFn/* wgsl */`

			fn compute( rayCount: u32, globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };
				let materialSortStorage = &${ params.materialSortStorage };

				let index = globalId.x;
				if ( index >= rayCount ) {

					return;

				}

				// the graph the slot's surface hit runs, after key 0 for the slots that run none
				var key = 0u;
				let objectIndex = rayDataStorage[ index ].hit.objectIndex;
				if ( objectIndex >= 0 && rayDataStorage[ index ].walkPending == 0u && rayDataStorage[ index ].fogScatter == 0u ) {

					let materialIndex = ${ objectsStorage }[ u32( objectIndex ) ].materialIndex;
					key = u32( clamp( ${ materialsStorage }[ materialIndex ].graphIndex + 1, 0, ${ MATERIAL_SORT_KEYS - 1 } ) );

				}

				${ writeIndices ? /* wgsl */`

					var position = 0u;
					for ( var k = 0u; k < key; k ++ ) {

						position += atomicLoad( &materialSortStorage[ ${ MATERIAL_SORT_COUNTS }u + k ] );

					}

					position += atomicAdd( &materialSortStorage[ ${ MATERIAL_SORT_CURSORS }u + key ], 1u );
					atomicStore( &materialSortStorage[ ${ MATERIAL_SORT_INDICES }u + position ], index );

				` : /* wgsl */`

					atomicAdd( &materialSortStorage[ ${ MATERIAL_SORT_COUNTS }u + key ], 1u );

				` }

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
