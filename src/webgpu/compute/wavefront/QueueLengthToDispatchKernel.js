import { IndirectStorageBufferAttribute, StorageBufferAttribute } from 'three/webgpu';
import { storage } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// Converts a queue's atomic length into indirect dispatch arguments so the trace kernels can be dispatched with
// exactly as many threads as there are queued rays. "lengthIndex" is the word that holds the length.
export class QueueLengthToDispatchKernel extends ComputeKernel {

	constructor( lengthIndex = 0, workgroupSize = 64 ) {

		const params = {
			queue: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toAtomic(),
			outputDispatch: storage( new IndirectStorageBufferAttribute( 3, 1 ), 'u32' ).setName( 'outputDispatch' ),
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute() -> void {

				let outputDispatch = &${ params.outputDispatch };

				let queueLength = atomicLoad( &${ params.queue }[ ${ lengthIndex }u ] );
				outputDispatch[ 0 ] = ( queueLength + ${ workgroupSize - 1 }u ) / ${ workgroupSize }u;
				outputDispatch[ 1 ] = 1u;
				outputDispatch[ 2 ] = 1u;

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
