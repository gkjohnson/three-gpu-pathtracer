import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// A path's diffuse, glossy and transmission bounces are packed into one u32, 8 bits each, indexed by the
// ScatterRecord's "scatterType". A count stops at the most 8 bits hold
const BOUNCE_COUNT_BITS = 8;
const BOUNCE_COUNT_MAX = ( 1 << BOUNCE_COUNT_BITS ) - 1;

// Counts a scatter of "scatterType" and returns whether it's past that kind's limit in "maxBounces", which is the
// number of bounces of the kind a path can take
export const countBounceFn = wgslTagFn/* wgsl */`
	fn countBounce( counts: ptr<function, u32>, scatterType: u32, maxBounces: vec3u ) -> bool {

		let shift = scatterType * ${ BOUNCE_COUNT_BITS }u;
		var count = ( *counts >> shift ) & ${ BOUNCE_COUNT_MAX }u;
		if ( count < ${ BOUNCE_COUNT_MAX }u ) {

			count ++;
			*counts += 1u << shift;

		}

		return count > maxBounces[ scatterType ];

	}
`;
