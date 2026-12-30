import { Vector2 } from 'three';
import { IndirectStorageBufferAttribute, StorageBufferAttribute } from 'three/webgpu';
import { uniform, storage, storageStruct } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { pixelQueueStruct } from './structs.js';

// Once the pixel queue is used up, empties it and writes the dispatch size of its rebuild. Otherwise the
// rebuild is dispatched with no threads.
export class PixelQueueRebuildDispatchKernel extends ComputeKernel {

	constructor( workgroupSize = 16 ) {

		const params = {
			targetDimensions: uniform( new Vector2() ),
			pixelQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), pixelQueueStruct ),
			outputDispatch: storage( new IndirectStorageBufferAttribute( 3, 1 ), 'u32' ).setName( 'outputDispatch' ),
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( targetDimensions: vec2u ) -> void {

				let outputDispatch = &${ params.outputDispatch };

				let frontCount = atomicLoad( &${ params.pixelQueue }.frontCount );
				let backCount = atomicLoad( &${ params.pixelQueue }.backCount );
				let frontCursor = atomicLoad( &${ params.pixelQueue }.frontCursor );
				let backCursor = atomicLoad( &${ params.pixelQueue }.backCursor );
				let isPassComplete = frontCursor >= frontCount && backCursor >= backCount;

				let groups = ( targetDimensions + vec2u( ${ workgroupSize - 1 }u ) ) / ${ workgroupSize }u;
				outputDispatch[ 0 ] = select( 0u, groups.x, isPassComplete );
				outputDispatch[ 1 ] = select( 0u, groups.y, isPassComplete );
				outputDispatch[ 2 ] = 1u;

				if ( isPassComplete ) {

					// split at the middle of the sample range the last rebuild recorded, if any
					let minSamples = atomicLoad( &${ params.pixelQueue }.minSamples );
					let maxSamples = atomicLoad( &${ params.pixelQueue }.maxSamples );
					atomicStore( &${ params.pixelQueue }.sampleCountMidpoint, select( ( minSamples + maxSamples ) / 2u, 0u, minSamples > maxSamples ) );

					atomicStore( &${ params.pixelQueue }.frontCount, 0u );
					atomicStore( &${ params.pixelQueue }.backCount, 0u );
					atomicStore( &${ params.pixelQueue }.frontCursor, 0u );
					atomicStore( &${ params.pixelQueue }.backCursor, 0u );
					atomicStore( &${ params.pixelQueue }.minSamples, 0xFFFFFFFFu );
					atomicStore( &${ params.pixelQueue }.maxSamples, 0u );

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
