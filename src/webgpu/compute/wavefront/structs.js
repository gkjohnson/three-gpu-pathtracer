import { StructTypeNode } from 'three/webgpu';
import { mediumStruct } from '../../nodes/medium.wgsl.js';
import { ContextStructTypeNode } from '../../nodes/ContextStructTypeNode.js';
import { isMediumUsed } from '../../nodes/features.js';

// Persistent per-path-slot state. One slot per in-flight path, holding everything needed to resolve
// the previous frame's trace results and stage the next bounce.
export const rayDataStruct = new ContextStructTypeNode( context => {

	const { shadingModel, lightCache } = context;
	const { features } = shadingModel;
	const members = {

		// zero once the path is finished
		throughputColor: 'vec3f',
		sampleIndex: 'uint',

		resultColor: 'vec4f',

		origin: 'vec3f',

		// whether the path still shows what the camera sees, with only transmissive scatters so far
		isCameraPath: 'uint',

		direction: 'vec3f',
		pixelIndex: 'uint',

		// the scatter pdf light hits are MIS weighted with and where that scatter left from, kept from the previous vertex
		// through surfaces hidden from shadow rays
		misOrigin: 'vec3f',
		misPdf: 'float',

		// where the path's last ray or medium walk left its result
		rayIntersectionIndex: 'int',

		// the bounces taken so far
		bounce: 'uint',

		// the smallest scatter pdf seen along the path, for the glossy filter
		minPdf: 'float',

		// alpha test pass throughs, counted separately from the bounce count, and how far along the ray they
		// moved the start of its traversal. The ray keeps the origin it scattered from
		alphaDepth: 'uint',
		rayStart: 'float',

		// the camera segment's maximum trace distance, carried across alpha pass throughs
		maxDist: 'float',

		// the first scatter's albedo and normal, 8 bits per channel, for the denoiser's auxiliary buffers
		auxAlbedo: 'uint',
		auxNormal: 'uint',

		// the diffuse, glossy and transmission bounces taken, 8 bits each, for their own limits. See "bounceCounts.wgsl.js"
		bounceCounts: 'uint',

		// whether the camera ray passed a light, which stays opaque against a transparent background or matte surface
		cameraHitLight: 'uint',

	};

	// members only some scenes need, ordered to leave the fewest gaps
	if ( features.isUsed( 'TRANSMISSION' ) ) {

		// the path's hero wavelength, negative until its reconstruction weight is applied at the
		// first dispersive interaction
		members.dispersionWavelength = 'float';

	}

	if ( features.isUsed( 'FOG' ) ) {

		// scatter events taken in fog, counted separately from the bounce count
		members.fogBounces = 'uint';

		// whether the staged hit is a scatter event in fog at "origin" rather than a surface
		members.fogScatter = 'uint';

		// the scatter distance sampled for the queued segment in fog, which it's traced up to, or zero outside of fog
		members.scatterDist = 'float';

	}

	if ( features.isUsed( 'SUBSURFACE' ) ) {

		// scatter events taken in subsurface walks, counted separately from the bounce count
		members.subsurfaceBounces = 'uint';

		// whether SubsurfaceKernel walks the path's next segment, cleared once the walk reaches a surface or ends
		members.walkPending = 'uint';

		// whether the staged segment starts at a subsurface scatter event, where no light is sampled
		members.mediumScattered = 'uint';

	}

	if ( lightCache !== null ) {

		// the light the last surface emitted, and its reflectance, as square roots in 8 bits, or zero if it isn't stored
		members.emittedLight = 'vec3f';
		members.cacheReflectance = 'uint';

		// the light LightCacheKernel found at the hit, with an alpha of 0 for none
		members.cachedLight = 'vec4f';

	}

	if ( isMediumUsed( context ) ) {

		// the medium the path is in, here to share the buffer under the storage buffer limit
		members.medium = mediumStruct.name;

	}

	return members;

}, 'RayData', [ mediumStruct ] );

// The "maxDist" of a queued surface a path starts on, with its normal as the "direction", which is a hit without tracing
export const START_SURFACE_DIST = - 1;

// A ray queued for BVH traversal by TraceRayKernel. A "maxDist" of zero traces unbounded.
export const traceQueuedRayStruct = new StructTypeNode( {

	origin: 'vec3f',
	maxDist: 'float',

	direction: 'vec3f',
	isCameraPath: 'uint',

}, 'TraceQueuedRay' );

// A shadow ray queued for TraceShadowRayKernel, which adds its light to its path slot
export const queuedShadowRayStruct = new ContextStructTypeNode( context => {

	const members = {

		origin: 'vec3f',
		maxDist: 'float',

		direction: 'vec3f',
		slot: 'uint',

		// the light it adds if nothing blocks it, from "getUnshadowedLight"
		light: 'vec4f',

	};

	if ( isMediumUsed( context ) ) {

		// the optical depth of the media the ray starts in
		members.mediumDepth = 'vec3f';

	}

	return members;

}, 'QueuedShadowRay' );

// Compact trace result, written by the trace kernels at the ray's queue index and consumed by LogicKernel and
// MaterialKernel the following frame. objectIndex < 0 encodes a miss.
export const intersectionResultStruct = new StructTypeNode( {

	barycoord: 'vec3f',
	objectIndex: 'int',

	position: 'vec3f',
	dist: 'float',

	normal: 'vec3f',
	side: 'float',

	// the vertex indices and the triangle's index in its object, as in the raycast's result
	indices: 'vec4u',

	// the light LogicKernel sampled for the hit, with a pdf of 0 for none
	lightDirection: 'vec3f',
	lightPdf: 'float',

	lightEmission: 'vec3f',
	lightDist: 'float',

	lightType: 'int',

	// the MIS weight of the hit's emission against sampling it as a light from the previous vertex
	emissionWeight: 'float',

}, 'TraceResult' );

// The queues are each one buffer bound with "storageStruct", their length or counters ahead of their elements. The
// length is always the first word, where QueueLengthToDispatchKernel reads it, and "*_QUEUE_HEADER" is the words
// before the elements.

// The ray and shadow ray queues. The length is padded to the rays' 16 byte alignment. The queues only name the rays'
// structs, so the kernels type the rays they read and write with "traceQueuedRayStruct" and "queuedShadowRayStruct",
// which declares them
export const RAY_QUEUE_HEADER = 4;
export const rayQueueStruct = new StructTypeNode( {
	length: { type: 'uint', atomic: true },
	rays: 'array<TraceQueuedRay>',
}, 'RayQueue' );

export const shadowRayQueueStruct = new StructTypeNode( {
	length: { type: 'uint', atomic: true },
	rays: 'array<QueuedShadowRay>',
}, 'ShadowRayQueue' );

// The path slots walking through a medium this pass, for SubsurfaceKernel
export const MEDIUM_QUEUE_HEADER = 1;
export const mediumQueueStruct = new StructTypeNode( {
	length: { type: 'uint', atomic: true },
	slots: 'array<u32>',
}, 'MediumQueue' );

// The pixel queue, which is rebuilt after each pass. Pixels behind the rest fill it from the front and the others
// from the back, split at the midpoint of the last rebuild's sample count range.
export const PIXEL_QUEUE_HEADER = 7;
export const pixelQueueStruct = new StructTypeNode( {
	frontCount: { type: 'uint', atomic: true },
	backCount: { type: 'uint', atomic: true },
	frontCursor: { type: 'uint', atomic: true },
	backCursor: { type: 'uint', atomic: true },
	minSamples: { type: 'uint', atomic: true },
	maxSamples: { type: 'uint', atomic: true },
	sampleCountMidpoint: { type: 'uint', atomic: true },
	pixels: 'array<u32>',
}, 'PixelQueue' );

// The path slots with work, in three lists: "traced" for LogicKernel, "shade" for MaterialKernel, and "sorted" with the
// shade list's slots sorted by material graph. They're in "slots", one after the other, each with room for every slot.
// LogicKernel reads "logicLength", since "tracedLength" is reset before it runs
export const SLOT_LISTS_HEADER = 3;
export const SHADE_LIST_LENGTH = 1;
export const SLOT_LIST_COUNT = 3;
export const TRACED_LIST = 0;
export const SHADE_LIST = 1;
export const SORTED_LIST = 2;
export const slotListsStruct = new StructTypeNode( {
	tracedLength: { type: 'uint', atomic: true },
	shadeLength: { type: 'uint', atomic: true },
	logicLength: { type: 'uint', atomic: true },
	slots: 'array<u32>',
}, 'SlotLists' );

// the pixel index of an idle path slot
export const NO_PIXEL = 0xFFFFFFFF;
