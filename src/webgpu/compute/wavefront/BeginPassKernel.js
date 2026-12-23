import { IndirectStorageBufferAttribute, StorageBufferAttribute } from 'three/webgpu';
import { storage, storageStruct } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { slotListsStruct } from './structs.js';

// Sizes LogicKernel's dispatch to the traced list, then empties both lists to be filled again
export class BeginPassKernel extends ComputeKernel {

	constructor( workgroupSize = 64 ) {

		const params = {
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),
			outputDispatch: storage( new IndirectStorageBufferAttribute( 3, 1 ), 'u32' ).setName( 'outputDispatch' ),
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute() -> void {

				let outputDispatch = &${ params.outputDispatch };

				let tracedLength = atomicLoad( &${ params.slotLists }.tracedLength );
				atomicStore( &${ params.slotLists }.logicLength, tracedLength );
				atomicStore( &${ params.slotLists }.tracedLength, 0u );
				atomicStore( &${ params.slotLists }.shadeLength, 0u );

				outputDispatch[ 0 ] = ( tracedLength + ${ workgroupSize - 1 }u ) / ${ workgroupSize }u;
				outputDispatch[ 1 ] = 1u;
				outputDispatch[ 2 ] = 1u;

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
