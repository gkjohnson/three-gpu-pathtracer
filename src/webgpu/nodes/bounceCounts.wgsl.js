import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// A path's bounce counts are packed into one u32, 8 bits each: the diffuse, glossy and transmission bounces, indexed
// by the ScatterRecord's "scatterType", then the transparent surfaces passed. A count stops at the most 8 bits hold
const BOUNCE_COUNT_BITS = 8;
const BOUNCE_COUNT_MAX = ( 1 << BOUNCE_COUNT_BITS ) - 1;
export const BOUNCE_TRANSPARENT = 3;

// The count of the kind "kind"
export const getBounceCountFn = wgslTagFn/* wgsl */`
	fn getBounceCount( counts: u32, kind: u32 ) -> u32 {

		return ( counts >> ( kind * ${ BOUNCE_COUNT_BITS }u ) ) & ${ BOUNCE_COUNT_MAX }u;

	}
`;

// The counts with one more of the kind "kind"
export const addBounceFn = wgslTagFn/* wgsl */`
	fn addBounce( counts: u32, kind: u32 ) -> u32 {

		let isFull = ${ getBounceCountFn }( counts, kind ) == ${ BOUNCE_COUNT_MAX }u;
		return select( counts + ( 1u << ( kind * ${ BOUNCE_COUNT_BITS }u ) ), counts, isFull );

	}
`;

// Counts a scatter of "scatterType" and returns whether it's past that kind's limit in "maxBounces", which is the
// number of bounces of the kind a path can take
export const countBounceFn = wgslTagFn/* wgsl */`
	fn countBounce( counts: ptr<function, u32>, scatterType: u32, maxBounces: vec3u ) -> bool {

		*counts = ${ addBounceFn }( *counts, scatterType );
		return ${ getBounceCountFn }( *counts, scatterType ) > maxBounces[ scatterType ];

	}
`;
