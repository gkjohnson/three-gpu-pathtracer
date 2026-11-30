import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rayDataStruct, MATERIAL_SORT_KEYS, MATERIAL_SORT_COUNTS, MATERIAL_SORT_CURSORS, MATERIAL_SORT_INDICES } from './structs.js';

// Sorts the path slots by the material graph their hit runs, so MaterialKernel's neighboring threads run the same
// graph. A counting sort in two passes, as in Cycles: "count" counts the slots per key, then "scatter" writes each
// slot after the slots of the lower keys. The slots are sorted within partitions of "partitionSize", so a thread's
// ray data stays near its neighbors'.
export class SortByMaterialKernel extends ComputeKernel {

	constructor( options = {} ) {

		const { scatter = false } = options;

		const params = {
			rayCount: uniform( 0, 'uint' ),
			partitionSize: uniform( 65536, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			queueCounters: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toAtomic(),

			globalId: globalId,
		};

		const objectsStorage = contextProxy( 'bvhData.storage.objects' );
		const materialsStorage = contextProxy( 'shadingModel.storage.materials' );

		const fn = wgslTagFn/* wgsl */`

			fn compute( rayCount: u32, partitionSize: u32, globalId: vec3u ) -> void {

				let rayDataStorage = &${ params.rayDataStorage };
				let queueCounters = &${ params.queueCounters };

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

				let partitionIndex = index / partitionSize;
				let counter = partitionIndex * ${ MATERIAL_SORT_KEYS }u + key;
				${ scatter ? /* wgsl */`

					// every slot is counted, so the partition starts at its first slot
					var position = partitionIndex * partitionSize;
					for ( var k = 0u; k < key; k ++ ) {

						position += atomicLoad( &queueCounters[ ${ MATERIAL_SORT_COUNTS }u + partitionIndex * ${ MATERIAL_SORT_KEYS }u + k ] );

					}

					position += atomicAdd( &queueCounters[ ${ MATERIAL_SORT_CURSORS }u + counter ], 1u );
					atomicStore( &queueCounters[ ${ MATERIAL_SORT_INDICES }u + position ], index );

				` : /* wgsl */`

					atomicAdd( &queueCounters[ ${ MATERIAL_SORT_COUNTS }u + counter ], 1u );

				` }

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
