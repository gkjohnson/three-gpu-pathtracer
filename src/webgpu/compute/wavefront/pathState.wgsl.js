import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { BOUNCE_TRANSPARENT, getBounceCountFn } from '../../nodes/bounceCounts.wgsl.js';

// The bits of the slot record's "flags"
// every scatter so far has been transmissive, for the background modes
export const FLAG_FULLY_TRANSMISSIVE = 1 << 0;

// SubsurfaceKernel walks the path's next segment, cleared once the walk reaches a surface or ends
export const FLAG_WALK_PENDING = 1 << 1;

// the staged segment starts at a subsurface scatter event, where no light is sampled
export const FLAG_MEDIUM_SCATTERED = 1 << 2;

// the staged hit is a scatter event in fog at "origin" rather than a surface
export const FLAG_FOG_SCATTER = 1 << 3;

// the camera ray passed a light, which stays opaque against a transparent background or matte surface
export const FLAG_CAMERA_HIT_LIGHT = 1 << 4;

// the light sampled at the staged hit is weighted against bsdf sampling with MIS
export const FLAG_LIGHT_MIS_WEIGHTED = 1 << 5;

export const hasFlagFn = wgslTagFn/* wgsl */`
	fn hasFlag( flags: u32, flag: u32 ) -> bool {

		return ( flags & flag ) != 0u;

	}
`;

export const setFlagFn = wgslTagFn/* wgsl */`
	fn setFlag( flags: u32, flag: u32, value: bool ) -> u32 {

		return select( flags & ~flag, flags | flag, value );

	}
`;

// The slot record's "mediumBounceCounts": the scatter events taken in fog in the low 16 bits, and in subsurface walks in
// the high 16, each counted separately from the bounces
export const getFogBouncesFn = wgslTagFn/* wgsl */`
	fn getFogBounces( mediumBounceCounts: u32 ) -> u32 {

		return mediumBounceCounts & 0xFFFFu;

	}
`;

export const getSubsurfaceBouncesFn = wgslTagFn/* wgsl */`
	fn getSubsurfaceBounces( mediumBounceCounts: u32 ) -> u32 {

		return mediumBounceCounts >> 16u;

	}
`;

export const packMediumBounceCountsFn = wgslTagFn/* wgsl */`
	fn packMediumBounceCounts( fogBounces: u32, subsurfaceBounces: u32 ) -> u32 {

		return min( fogBounces, 0xFFFFu ) | ( min( subsurfaceBounces, 0xFFFFu ) << 16u );

	}
`;

// The depth a path's random numbers are drawn at: its bounces, transparent surfaces passed and subsurface scatters
export const getRandomDepthFn = wgslTagFn/* wgsl */`
	fn getRandomDepth( bounce: u32, bounceCounts: u32, mediumBounceCounts: u32 ) -> u32 {

		let transparentBounces = ${ getBounceCountFn }( bounceCounts, ${ BOUNCE_TRANSPARENT }u );
		return bounce + transparentBounces + ${ getSubsurfaceBouncesFn }( mediumBounceCounts );

	}
`;
