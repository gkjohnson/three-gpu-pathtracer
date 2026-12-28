import { StructTypeNode } from 'three/webgpu';
import { mediumStruct } from '../../nodes/medium.wgsl.js';
import { hitRecordStruct } from '../../nodes/structs.wgsl.js';
import { ContextStructTypeNode } from '../../nodes/ContextStructTypeNode.js';
import { isMediumUsed } from '../../nodes/features.js';

// Persistent per-path-slot state. One slot per in-flight path, holding everything needed to resolve
// the previous frame's trace results and stage the next bounce.
const rayDataMembers = {

	throughputColor: 'vec3f',
	sampleIndex: 'uint',

	resultColor: 'vec4f',

	emission: 'vec3f',
	scatterPdf: 'float',

	scatterColor: 'vec3f',

	// the smallest scatter pdf seen along the path, for the glossy filter
	minPdf: 'float',

	origin: 'vec3f',

	// whether the path still shows what the camera sees, with only transmissive scatters so far
	isCameraPath: 'uint',

	direction: 'vec3f',
	pixelIndex: 'uint',

	lightDirection: 'vec3f',
	lightPdf: 'float',

	lightEmission: 'vec3f',
	lightDist: 'float',

	lightEvalColor: 'vec3f',
	lightEvalPdf: 'float',

	rayIntersectionIndex: 'int',
	shadowRayIntersectionIndex: 'int',
	lightType: 'int',

	// the scatter pdf light hits are MIS weighted with and where that scatter left from, kept from the previous vertex
	// through surfaces hidden from shadow rays
	misOrigin: 'vec3f',
	misPdf: 'float',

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

	// the MIS weight of the staged hit's emission against sampling it as a light from the previous vertex
	emissionWeight: 'float',

};

// The path's last surface hit, nested first, then the members every scene needs and those only some features need,
// ordered to leave the fewest gaps
export const rayDataStruct = new ContextStructTypeNode( context => {

	const { shadingModel, lightCache } = context;
	const { features } = shadingModel;
	const members = { hit: hitRecordStruct.name, ...rayDataMembers };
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

		// the reflectance of the vertex's surface, as square roots in 8 bits, or zero if it isn't stored
		members.cacheReflectance = 'uint';

	}

	if ( isMediumUsed( context ) ) {

		// the medium the path is in, here to share the buffer under the storage buffer limit
		members.medium = mediumStruct.name;

	}

	return members;

}, 'RayData', [ hitRecordStruct, mediumStruct ] );

// A ray queued for BVH traversal by TraceRayKernel. A "maxDist" of zero traces unbounded.
export const traceQueuedRayStruct = new StructTypeNode( {

	origin: 'vec3f',
	maxDist: 'float',

	direction: 'vec3f',
	isCameraPath: 'uint',

}, 'TraceQueuedRay' );

// A shadow ray queued for TraceShadowRayKernel
export const queuedShadowRayStruct = new ContextStructTypeNode( context => {

	const members = {

		origin: 'vec3f',
		maxDist: 'float',

		direction: 'vec3f',

	};

	if ( isMediumUsed( context ) ) {

		// the optical depth of the media the ray starts in
		members.mediumDepth = 'vec3f';

	}

	return members;

}, 'QueuedShadowRay' );

// Compact trace result, written by the trace kernels at the ray's queue index and consumed by
// LogicKernel the following frame. objectIndex < 0 encodes a miss.
export const intersectionResultStruct = new StructTypeNode( {

	barycoord: 'vec3f',
	objectIndex: 'int',

	position: 'vec3f',
	dist: 'float',

	normal: 'vec3f',
	side: 'float',

	// the vertex indices and the triangle's index in its object, as in the raycast's result
	indices: 'vec4u',

}, 'TraceResult' );

// Shadow ray trace result, written by TraceShadowRayKernel at the ray's queue index and consumed by
// LogicKernel the following frame. objectIndex >= 0 encodes an occluded light.
export const shadowTraceResultStruct = new StructTypeNode( {

	// the light let through by the partially transparent surfaces and the volumes passed
	transmittance: 'vec3f',

	objectIndex: 'int',

	// the share of bsdf rays the skipped faces would stop, whose light weight moves to the light sample
	skippedOcclusion: 'float',

}, 'ShadowTraceResult' );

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

// The path slots with work, in two lists: "traced" for LogicKernel and "shade" for MaterialKernel. Both are in "slots",
// one after the other, each with room for every slot. LogicKernel reads "logicLength", since "tracedLength" is reset
// before it runs
export const SLOT_LISTS_HEADER = 3;
export const SHADE_LIST_LENGTH = 1;
export const SLOT_LIST_COUNT = 2;
export const TRACED_LIST = 0;
export const SHADE_LIST = 1;
export const slotListsStruct = new StructTypeNode( {
	tracedLength: { type: 'uint', atomic: true },
	shadeLength: { type: 'uint', atomic: true },
	logicLength: { type: 'uint', atomic: true },
	slots: 'array<u32>',
}, 'SlotLists' );

// the pixel index of an idle path slot
export const NO_PIXEL = 0xFFFFFFFF;
