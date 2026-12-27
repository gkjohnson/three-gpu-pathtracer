import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { contextProxy, wgslTagFn, wgslTagCode } from 'three-mesh-bvh/webgpu';
import { rayDataStruct, intersectionResultStruct, slotListsStruct, SLOT_LIST_COUNT, SHADE_LIST, SORTED_LIST } from './structs.js';
import { ifFeature } from '../../nodes/features.js';

// Sorts the path slots by material graph so neighboring MaterialKernel threads run the same graph. A counting sort, as
// in Cycles: "count" counts the slots per graph, "offsets" turns the counts into offsets on one thread, and "write"
// writes each slot's index at its graph's next offset.
export class SortByMaterialKernel extends ComputeKernel {

	constructor( options = {} ) {

		const { pass = 'count' } = options;

		const params = {
			keyCount: uniform( 1, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ).toReadOnly(),
			rayIntersectionsStorage: storage( new StorageBufferAttribute( 1, 1 ), intersectionResultStruct ).toReadOnly(),
			materialSortOffsets: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toAtomic(),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),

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
			let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;

			// past the end of the shade list
			if ( globalId.x >= atomicLoad( &${ params.slotLists }.shadeLength ) ) {

				return;

			}

			let index = ${ params.slotLists }.slots[ ${ SHADE_LIST }u * listStride + globalId.x ];

			// the key is the material's graph, which only shading models with material graphs have
			var key = 0u;
			${ ifFeature( 'MATERIAL_GRAPHS' )/* wgsl */`
				// medium walks and fog scatters have no material
				var isSurfaceHit = true;
				${ ifFeature( 'SUBSURFACE' )/* wgsl */`
					isSurfaceHit = isSurfaceHit && rayDataStorage[ index ].walkPending == 0u;
				` }
				${ ifFeature( 'FOG' )/* wgsl */`
					isSurfaceHit = isSurfaceHit && rayDataStorage[ index ].fogScatter == 0u;
				` }
				if ( isSurfaceHit ) {

					let objectIndex = ${ params.rayIntersectionsStorage }[ u32( rayDataStorage[ index ].rayIntersectionIndex ) ].objectIndex;
					let materialIndex = ${ objectsStorage }[ u32( objectIndex ) ].materialIndex;
					key = u32( ${ materialsStorage }[ materialIndex ].graphIndex + 1 );

				}
			` }

			${ pass === 'write' ? wgslTagCode/* wgsl */`

				let position = atomicAdd( &${ params.materialSortOffsets }[ key ], 1u );
				${ params.slotLists }.slots[ ${ SORTED_LIST }u * listStride + position ] = index;

			` : wgslTagCode/* wgsl */`

				atomicAdd( &${ params.materialSortOffsets }[ key ], 1u );

			` }

		`;

		const fn = wgslTagFn/* wgsl */`

			fn compute( keyCount: u32, globalId: vec3u ) -> void {

				${ pass === 'offsets' ? offsetsPass : slotPass }

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
