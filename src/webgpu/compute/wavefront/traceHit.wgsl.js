import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from '../../nodes/structs.wgsl.js';
import { intersectionResultStruct } from './structs.js';

// returns the hit of a trace result, found at the given bounce
export const getTraceHitFn = wgslTagFn/* wgsl */`

	fn getTraceHit( traceResult: ${ intersectionResultStruct }, bounce: u32 ) -> ${ hitRecordStruct } {

		var hit: ${ hitRecordStruct };
		hit.barycoord = traceResult.barycoord;
		hit.objectIndex = traceResult.objectIndex;
		hit.normal = traceResult.normal;
		hit.side = traceResult.side;
		hit.indices = traceResult.indices.xyz;
		hit.dist = traceResult.dist;
		hit.bounce = bounce;
		return hit;

	}

`;
