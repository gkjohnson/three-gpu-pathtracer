import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, globalId } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { contextProxy, wgslTagFn, wgslTagCode } from 'three-mesh-bvh/webgpu';
import { rayDataStruct } from './structs.js';
import { ifFeature } from '../../nodes/features.js';
import { FLAG_WALK_PENDING, FLAG_FOG_SCATTER, hasFlagFn } from './pathState.wgsl.js';

// Sorts the path slots by material graph so neighboring MaterialKernel threads run the same graph. A counting sort, as
// in Cycles: "count" counts the slots per graph, "offsets" turns the counts into offsets on one thread, and "write"
// writes each slot's index at its graph's next offset.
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

			// the key is the material's graph, which only shading models with material graphs have
			var key = 0u;
			${ ifFeature( 'MATERIAL_GRAPHS' )/* wgsl */`
				let objectIndex = rayDataStorage[ index ].hit.objectIndex;
				let flags = rayDataStorage[ index ].flags;
				let isSurfaceHit = ! ${ hasFlagFn }( flags, ${ FLAG_WALK_PENDING }u ) && ! ${ hasFlagFn }( flags, ${ FLAG_FOG_SCATTER }u );
				if ( objectIndex >= 0 && isSurfaceHit ) {

					let materialIndex = ${ objectsStorage }[ u32( objectIndex ) ].materialIndex;
					key = u32( ${ materialsStorage }[ materialIndex ].graphIndex + 1 );

				}
			` }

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
