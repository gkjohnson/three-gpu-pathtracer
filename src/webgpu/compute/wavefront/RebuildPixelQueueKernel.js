import { Vector2 } from 'three';
import { StorageBufferAttribute } from 'three/webgpu';
import { uniform, storageStruct, textureStore, globalId, localId, wgsl } from 'three/tsl';
import { ComputeKernel } from '../ComputeKernel.js';
import { createSampleCountTarget } from '../targets.js';
import { contextProxy, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { SAMPLE_ACTIVE_FLAG, SAMPLE_COUNT_MASK } from '../../constants.js';
import { pixelQueueStruct } from './structs.js';

const workgroupVars = wgsl( /* wgsl */`
	var<workgroup> sharedMidpoint: u32;
	var<workgroup> sharedFrontCount: atomic<u32>;
	var<workgroup> sharedBackCount: atomic<u32>;
	var<workgroup> sharedFrontBase: u32;
	var<workgroup> sharedBackBase: u32;
	var<workgroup> sharedMinSamples: atomic<u32>;
	var<workgroup> sharedMaxSamples: atomic<u32>;
` );

// Rebuilds the pixel queue, putting the pixels with fewer samples at the front. Each thread handles one pixel,
// and each workgroup reserves its queue entries together.
export class RebuildPixelQueueKernel extends ComputeKernel {

	constructor() {

		const params = {
			targetDimensions: uniform( new Vector2() ),
			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadOnly(),
			pixelQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), pixelQueueStruct ),
			globalId: globalId,
			localId: localId,
		};

		const maxSamples = contextProxy( 'maxSamples' );

		const fn = wgslTagFn/* wgsl */`
			${ [ workgroupVars ] }
			fn compute( targetDimensions: vec2u, globalId: vec3u, localId: vec3u ) -> void {

				// 1. Load the midpoint and initialize workgroup sample bounds (other counters start at zero)
				let isLeader = ( localId.x | localId.y ) == 0u;
				if ( isLeader ) {

					sharedMidpoint = atomicLoad( &${ params.pixelQueue }.sampleCountMidpoint );
					atomicStore( &sharedMinSamples, 0xFFFFFFFFu );

				}
				workgroupBarrier();

				// 2. Classify each pixel as front or back, reserve a workgroup-local slot, and update local bounds
				// TODO: the midpoint comes from the previous rebuild's sample range, a pass late. Measuring the range
				// before the rebuild needs another full resolution pass
				let midpoint = sharedMidpoint;
				// threads outside the target stay in the workgroup to reach every barrier
				let uv = globalId.xy;
				var eligible = false;
				var isFront = false;
				var localSlot = 0u;

				if ( all( uv < targetDimensions ) ) {

					let combinedField = textureLoad( ${ params.sampleCountTarget }, uv ).r;
					let samples = combinedField & ${ SAMPLE_COUNT_MASK }u;
					let isActive = ( combinedField & ${ SAMPLE_ACTIVE_FLAG }u ) != 0u;
					let isFinished = ${ maxSamples } != 0u && samples >= ${ maxSamples };
					if ( ! isActive && ! isFinished ) {

						eligible = true;
						isFront = samples <= midpoint;
						if ( isFront ) {

							localSlot = atomicAdd( &sharedFrontCount, 1u );

						} else {

							localSlot = atomicAdd( &sharedBackCount, 1u );

						}
						atomicMin( &sharedMinSamples, samples );
						atomicMax( &sharedMaxSamples, samples );

					}

				}
				workgroupBarrier();

				// 3. Reserve one contiguous global range per queue half and merge workgroup sample bounds
				if ( isLeader ) {

					let frontCount = atomicLoad( &sharedFrontCount );
					let backCount = atomicLoad( &sharedBackCount );
					if ( frontCount > 0u ) {

						sharedFrontBase = atomicAdd( &${ params.pixelQueue }.frontCount, frontCount );

					}
					if ( backCount > 0u ) {

						sharedBackBase = atomicAdd( &${ params.pixelQueue }.backCount, backCount );

					}
					if ( ( frontCount | backCount ) > 0u ) {

						atomicMin( &${ params.pixelQueue }.minSamples, atomicLoad( &sharedMinSamples ) );
						atomicMax( &${ params.pixelQueue }.maxSamples, atomicLoad( &sharedMaxSamples ) );

					}

				}
				workgroupBarrier();

				// 4. Write each eligible pixel into its reserved slot in the global queue
				if ( eligible ) {

					var queueIndex: u32;
					if ( isFront ) {

						queueIndex = sharedFrontBase + localSlot;

					} else {

						queueIndex = arrayLength( &${ params.pixelQueue }.pixels ) - 1u - ( sharedBackBase + localSlot );

					}
					${ params.pixelQueue }.pixels[ queueIndex ] = ( uv.x << 16 ) | uv.y;

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
