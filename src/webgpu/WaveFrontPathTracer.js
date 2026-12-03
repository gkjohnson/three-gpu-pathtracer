import { StorageBufferAttribute, Vector2 } from 'three/webgpu';
import { PopulatePixelIndicesKernel } from './compute/wavefront/PopulatePixelIndicesKernel.js';
import { LogicKernel } from './compute/wavefront/LogicKernel.js';
import { MaterialKernel } from './compute/wavefront/MaterialKernel.js';
import { SortByMaterialKernel } from './compute/wavefront/SortByMaterialKernel.js';
import { TraceRayKernel } from './compute/wavefront/TraceRayKernel.js';
import { TraceShadowRayKernel } from './compute/wavefront/TraceShadowRayKernel.js';
import { SubsurfaceKernel } from './compute/wavefront/SubsurfaceKernel.js';
import { QueueMediumWalksKernel } from './compute/wavefront/QueueMediumWalksKernel.js';
import { CameraRayKernel } from './compute/wavefront/CameraRayKernel.js';
import { CameraMediumKernel } from './compute/wavefront/CameraMediumKernel.js';
import { QueueLengthToDispatchKernel } from './compute/wavefront/QueueLengthToDispatchKernel.js';
import { ResetSlotsKernel } from './compute/wavefront/ResetSlotsKernel.js';
import { PixelQueueRebuildDispatchKernel } from './compute/wavefront/PixelQueueRebuildDispatchKernel.js';
import { RebuildPixelQueueKernel } from './compute/wavefront/RebuildPixelQueueKernel.js';
import { ZeroOutBufferKernel } from './compute/ZeroOutBufferKernel.js';
import { CopyBufferKernel } from './compute/CopyBufferKernel.js';
import {
	rayDataStruct, traceQueuedRayStruct, intersectionResultStruct, shadowTraceResultStruct, pixelQueueInfoStruct,
	RAY_QUEUE_LENGTH, SHADOW_RAY_QUEUE_LENGTH, QUEUE_COUNTER_COUNT,
	MEDIUM_QUEUE_LENGTH, MEDIUM_QUEUE_HEADER,
} from './compute/wavefront/structs.js';
import { PathTracerBackend } from './PathTracerBackend.js';
import { FILTER_GLOSSY_DISABLED } from './nodes/material.wgsl.js';

// set the buffers to the max possible size supported by default (128MB)
// TODO: this can be increased based on platform.
const MAX_BUFFER_SIZE = 134217728;

// the persistent path-slot pool is sized off the ray data struct; every other per-slot buffer
// ( queues, intersections ) is sized to the same count so a full pool can never overflow them
const MAX_RAY_DATA_COUNT = Math.floor( MAX_BUFFER_SIZE / ( rayDataStruct.getLength() * 4 ) );

const LOW_RES_ITERATIONS = 5;

const MAX_SAMPLE_ITERATIONS = 32;

const SAMPLE_COUNT_READBACK_INTERVAL_MS = 250;

export class WaveFrontPathTracer extends PathTracerBackend {

	constructor( renderer ) {

		super( renderer );

		// options
		this.globalSeed = 0;

		// scatter events a medium walk takes per pass
		this.mediumStepsPerPass = 16;

		// The path slot pool, sized to the frame budget and resized in the render loop as the budget
		// changes. Every per-slot buffer is allocated to the same count so a full pool can never
		// overflow them.
		this.rayCount = 0;

		// persistent per-path state, one slot per in-flight path
		this.rayDataStorage = null;

		// append-only trace queues, with their lengths in the counters buffer
		this.rayQueue = null;
		this.shadowRayQueue = null;
		this.queueCounters = new StorageBufferAttribute( new Uint32Array( QUEUE_COUNTER_COUNT ), 1 );
		this.queueCounters.name = 'Queue Counters';

		// the slot indices sorted by material graph, and the offset of each graph in them
		this.materialSortIndices = null;
		this.materialSortOffsets = null;

		// per-queue-slot trace results, indexed by the ray's position in its queue. The ray results also
		// hold the hits of medium walks, filled from the back
		this.rayIntersectionsStorage = null;
		this.shadowRayIntersectionsStorage = null;

		// the slots walking a medium this pass
		this.mediumQueue = null;

		// pixel indices waiting for a free path slot, sized to the resolution, and the queue's counters
		this.pixelQueue = null;
		this.pixelQueueInfo = new StorageBufferAttribute( new Uint32Array( pixelQueueInfoStruct.getLength() ), pixelQueueInfoStruct.getLength() );
		this.pixelQueueInfo.name = 'Pixel Queue Info';

		// kernels
		this.populatePixelIndicesKernel = new PopulatePixelIndicesKernel().setWorkgroupSize( 8, 8, 1 );
		this.logicKernel = new LogicKernel().setWorkgroupSize( 64, 1, 1 );
		this.materialKernel = new MaterialKernel().setWorkgroupSize( 64, 1, 1 );
		this.countSortKeysKernel = new SortByMaterialKernel( { pass: 'count' } ).setWorkgroupSize( 64, 1, 1 );
		this.sortKeyOffsetsKernel = new SortByMaterialKernel( { pass: 'offsets' } ).setWorkgroupSize( 1, 1, 1 );
		this.writeSortedIndicesKernel = new SortByMaterialKernel( { pass: 'write' } ).setWorkgroupSize( 64, 1, 1 );
		this.traceRayKernel = new TraceRayKernel().setWorkgroupSize( 64, 1, 1 );
		this.traceShadowRayKernel = new TraceShadowRayKernel().setWorkgroupSize( 64, 1, 1 );
		this.subsurfaceKernel = new SubsurfaceKernel().setWorkgroupSize( 64, 1, 1 );
		this.queueMediumWalksKernel = new QueueMediumWalksKernel().setWorkgroupSize( 64, 1, 1 );
		this.cameraRayKernel = new CameraRayKernel().setWorkgroupSize( 64, 1, 1 );
		this.cameraMediumKernel = new CameraMediumKernel().setWorkgroupSize( 64, 1, 1 );
		this.rayDispatchConverter = new QueueLengthToDispatchKernel( RAY_QUEUE_LENGTH ).setWorkgroupSize( 1, 1, 1 );
		this.shadowDispatchConverter = new QueueLengthToDispatchKernel( SHADOW_RAY_QUEUE_LENGTH ).setWorkgroupSize( 1, 1, 1 );
		this.mediumDispatchConverter = new QueueLengthToDispatchKernel( MEDIUM_QUEUE_LENGTH ).setWorkgroupSize( 1, 1, 1 );

		// pool resizing: carry live slots into a reallocated pool and idle the rest
		this.resetSlotsKernel = new ResetSlotsKernel().setWorkgroupSize( 64, 1, 1 );
		this.copyRayDataKernel = new CopyBufferKernel( rayDataStruct ).setWorkgroupSize( 64, 1, 1 );

		// rebuilds the pixel queue after each pass through it
		this.pixelQueueRebuildDispatchKernel = new PixelQueueRebuildDispatchKernel( 8 ).setWorkgroupSize( 1, 1, 1 );
		this.rebuildPixelQueueKernel = new RebuildPixelQueueKernel().setWorkgroupSize( 8, 8, 1 );

		this.cameraRayKernel.pixelQueueInfo = this.pixelQueueInfo;
		this.populatePixelIndicesKernel.pixelQueueInfo = this.pixelQueueInfo;
		this.pixelQueueRebuildDispatchKernel.pixelQueueInfo = this.pixelQueueInfo;
		this.rebuildPixelQueueKernel.pixelQueueInfo = this.pixelQueueInfo;

		// the logic kernel clamps the light it gathers
		this.logicKernel.context.clampDirect = this.clampDirect;
		this.logicKernel.context.clampIndirect = this.clampIndirect;

		// clear kernels
		this.zeroDispatchKernel = new ZeroOutBufferKernel().setWorkgroupSize( 1, 1, 1 );

	}

	setBVHData( bvhData ) {

		this.materialKernel.context.bvhData = bvhData;
		this.countSortKeysKernel.context.bvhData = bvhData;
		this.writeSortedIndicesKernel.context.bvhData = bvhData;
		this.traceRayKernel.context.bvhData = bvhData;
		this.traceShadowRayKernel.context.bvhData = bvhData;
		this.subsurfaceKernel.context.bvhData = bvhData;
		this.cameraRayKernel.context.bvhData = bvhData;
		this.cameraMediumKernel.context.bvhData = bvhData;
		this.logicKernel.context.bvhData = bvhData;
		this.rebuild();

	}

	rebuild() {

		super.rebuild();

		// recompile the kernels that bake in the scene, camera, random and shading model functions
		this.logicKernel.needsUpdate = true;
		this.materialKernel.needsUpdate = true;
		this.countSortKeysKernel.needsUpdate = true;
		this.writeSortedIndicesKernel.needsUpdate = true;
		this.traceRayKernel.needsUpdate = true;
		this.traceShadowRayKernel.needsUpdate = true;
		this.subsurfaceKernel.needsUpdate = true;
		this.cameraRayKernel.needsUpdate = true;
		this.cameraMediumKernel.needsUpdate = true;
		this.reset();

	}

	setRandom( random ) {

		this.logicKernel.context.random = random;
		this.materialKernel.context.random = random;
		this.cameraRayKernel.context.random = random;
		this.traceRayKernel.context.random = random;
		this.traceShadowRayKernel.context.random = random;
		this.subsurfaceKernel.context.random = random;
		this.cameraMediumKernel.context.random = random;
		this.rebuild();

	}

	setShadingModel( shadingModel ) {

		// the ray traversal reads the shading model's materials, and the kernels its features
		this.logicKernel.context.shadingModel = shadingModel;
		this.materialKernel.context.shadingModel = shadingModel;
		this.countSortKeysKernel.context.shadingModel = shadingModel;
		this.writeSortedIndicesKernel.context.shadingModel = shadingModel;
		this.traceRayKernel.context.shadingModel = shadingModel;
		this.traceShadowRayKernel.context.shadingModel = shadingModel;
		this.subsurfaceKernel.context.shadingModel = shadingModel;
		this.cameraMediumKernel.context.shadingModel = shadingModel;
		this.logicKernel.context.shadingModel = shadingModel;
		this.rebuild();

	}

	setCameraUniforms( cameraUniforms ) {

		this.logicKernel.context.camera = cameraUniforms;
		this.materialKernel.context.camera = cameraUniforms;
		this.traceRayKernel.context.camera = cameraUniforms;
		this.traceShadowRayKernel.context.camera = cameraUniforms;
		this.subsurfaceKernel.context.camera = cameraUniforms;
		this.cameraMediumKernel.context.camera = cameraUniforms;
		this.rebuild();

	}

	setFilterGlossy( value ) {

		// the kernel takes the inverted threshold, mirroring Cycles
		this.materialKernel.filterGlossy = value === 0 ? FILTER_GLOSSY_DISABLED : 1 / value;
		this.reset();

	}

	setTransmissiveBackground( value ) {

		this.logicKernel.transmissiveBackground = value;
		this.reset();

	}

	setLightsInfo( lightsInfo ) {

		this.logicKernel.lightsInfo = lightsInfo;
		this.logicKernel.envInfo = lightsInfo.envInfo;
		this.rebuild();

	}

	setMultipleImportanceSampling( enabled ) {

		this.logicKernel.misEnabled = enabled ? 1 : 0;
		this.reset();

	}

	setBackgroundInfo( backgroundInfo ) {

		this.logicKernel.backgroundInfo = backgroundInfo;
		this.rebuild();

	}

	dispose() {

		super.dispose();

		this.rayDataStorage?.dispose();
		this.rayQueue?.dispose();
		this.shadowRayQueue?.dispose();
		this.queueCounters.dispose();
		this.materialSortIndices?.dispose();
		this.materialSortOffsets?.dispose();
		this.rayIntersectionsStorage?.dispose();
		this.shadowRayIntersectionsStorage?.dispose();
		this.mediumQueue?.dispose();
		this.pixelQueue?.dispose();
		this.pixelQueueInfo.dispose();

		// TODO: the dispatch converters own their indirect dispatch buffers, they should dispose of them themselves
		this.rayDispatchConverter.outputDispatch.dispose();
		this.shadowDispatchConverter.outputDispatch.dispose();
		this.mediumDispatchConverter.outputDispatch.dispose();
		this.pixelQueueRebuildDispatchKernel.outputDispatch.dispose();

		this.populatePixelIndicesKernel.dispose();
		this.logicKernel.dispose();
		this.materialKernel.dispose();
		this.countSortKeysKernel.dispose();
		this.sortKeyOffsetsKernel.dispose();
		this.writeSortedIndicesKernel.dispose();
		this.traceRayKernel.dispose();
		this.traceShadowRayKernel.dispose();
		this.subsurfaceKernel.dispose();
		this.queueMediumWalksKernel.dispose();
		this.cameraRayKernel.dispose();
		this.cameraMediumKernel.dispose();
		this.rayDispatchConverter.dispose();
		this.shadowDispatchConverter.dispose();
		this.mediumDispatchConverter.dispose();
		this.resetSlotsKernel.dispose();
		this.copyRayDataKernel.dispose();
		this.zeroDispatchKernel.dispose();
		this.pixelQueueRebuildDispatchKernel.dispose();
		this.rebuildPixelQueueKernel.dispose();

	}

	// The queue is sized to the pixel count so it can hold every pixel. A low res preview keeps a larger
	// queue rather than reallocate it on every switch to and from full resolution.
	_updatePixelQueue( width, height ) {

		const size = Math.max( width * height, 1 );
		const length = this.pixelQueue ? this.pixelQueue.array.length : 0;
		if ( length < size || ( length !== size && ! this.lowResMode ) ) {

			this.pixelQueue?.dispose();
			this.pixelQueue = new StorageBufferAttribute( new Float32Array( size ), size );
			this.pixelQueue.name = 'Pixel Queue';

			// three rebinds a swapped buffer, so the kernels keep their compiled pipelines
			this.cameraRayKernel.pixelQueue = this.pixelQueue;
			this.populatePixelIndicesKernel.pixelQueue = this.pixelQueue;
			this.rebuildPixelQueueKernel.pixelQueue = this.pixelQueue;

		}

	}

	// Reallocates the per slot buffers to "count" slots. Slots that survive carry their ray data
	// over, dropped slots clear their pixel's active flag, and added slots start idle. Only
	// the slots in use, up to the pixel count, hold pixels. The trace queues and results only live
	// within a frame, so they start empty.
	_resizePool( count, pixelCount ) {

		const { resetSlotsKernel, copyRayDataKernel } = this;
		const previousCount = this.rayCount;
		const previousActive = Math.min( previousCount, pixelCount );
		const active = Math.min( count, pixelCount );

		resetSlotsKernel.sampleCountTarget = this.sampleCountTarget;
		if ( active < previousActive ) {

			resetSlotsKernel.rayDataStorage = this.rayDataStorage;
			resetSlotsKernel.start = active;
			resetSlotsKernel.end = previousActive;
			resetSlotsKernel.addingSlots = false;
			this.dispatch( resetSlotsKernel, resetSlotsKernel.getDispatchSize( previousActive - active, 1, 1 ) );

		}

		const rayDataStorage = new StorageBufferAttribute( count, rayDataStruct.getLength() );
		rayDataStorage.name = 'Ray Data';

		const rayQueue = new StorageBufferAttribute( count, traceQueuedRayStruct.getLength() );
		rayQueue.name = 'Ray Queue';

		const shadowRayQueue = new StorageBufferAttribute( count, traceQueuedRayStruct.getLength() );
		shadowRayQueue.name = 'Shadow Ray Queue';

		// Traced rays fill the results from the front at their queue index, and SubsurfaceKernel fills them from the
		// back with the hits of medium walks. In a round each path slot either queues one ray or walks a medium,
		// never both, so the two ranges together never exceed the slot count and can't overlap
		const rayIntersectionsStorage = new StorageBufferAttribute( count, intersectionResultStruct.getLength() );
		rayIntersectionsStorage.name = 'Ray Intersections';

		const shadowRayIntersectionsStorage = new StorageBufferAttribute( count, shadowTraceResultStruct.getLength() );
		shadowRayIntersectionsStorage.name = 'Shadow Ray Intersections';

		const materialSortIndices = new StorageBufferAttribute( new Uint32Array( count ), count );
		materialSortIndices.name = 'Material Sort Indices';

		const mediumQueueSize = MEDIUM_QUEUE_HEADER + count;
		const mediumQueue = new StorageBufferAttribute( new Uint32Array( mediumQueueSize ), mediumQueueSize );
		mediumQueue.name = 'Medium Queue';

		const copyCount = Math.min( count, previousCount );
		if ( copyCount > 0 ) {

			copyRayDataKernel.source = this.rayDataStorage;
			copyRayDataKernel.target = rayDataStorage;
			copyRayDataKernel.count = copyCount;
			this.dispatch( copyRayDataKernel, copyRayDataKernel.getDispatchSize( copyCount, 1, 1 ) );

		}

		this.rayDataStorage?.dispose();
		this.rayQueue?.dispose();
		this.shadowRayQueue?.dispose();
		this.materialSortIndices?.dispose();
		this.rayIntersectionsStorage?.dispose();
		this.shadowRayIntersectionsStorage?.dispose();
		this.mediumQueue?.dispose();

		this.rayDataStorage = rayDataStorage;
		this.rayQueue = rayQueue;
		this.shadowRayQueue = shadowRayQueue;
		this.materialSortIndices = materialSortIndices;
		this.rayIntersectionsStorage = rayIntersectionsStorage;
		this.shadowRayIntersectionsStorage = shadowRayIntersectionsStorage;
		this.mediumQueue = mediumQueue;
		this.rayCount = count;

		if ( active > previousActive ) {

			resetSlotsKernel.rayDataStorage = rayDataStorage;
			resetSlotsKernel.start = previousActive;
			resetSlotsKernel.end = active;
			resetSlotsKernel.addingSlots = true;
			this.dispatch( resetSlotsKernel, resetSlotsKernel.getDispatchSize( active - previousActive, 1, 1 ) );

		}

	}

	// The slot count the current budget asks for, capped by the pool limit and the pixels left to sample, since each
	// pixel has one path in flight. That's rounded up to a power of two so the pool isn't reallocated at every
	// measurement
	_getRequestedSlotCount( unfinishedPixels ) {

		const budgetSlots = Math.max( 1, Math.floor( this.frameBudget ) );
		const pixelSlots = 2 ** Math.ceil( Math.log2( Math.max( unfinishedPixels, 1 ) ) );
		return Math.min( MAX_RAY_DATA_COUNT, budgetSlots, pixelSlots );

	}

	// a preview runs at least this many iterations so its samples finish within the frame
	_getPreviewIterations() {

		return Math.max( 1, Math.min( this.maxBounces, LOW_RES_ITERATIONS ) );

	}

	// a preview steps every path several times, so it covers that many fewer pixels than the budget
	getPreviewPixelBudget() {

		return Math.min( this.frameBudget / this._getPreviewIterations(), MAX_RAY_DATA_COUNT );

	}

	// Resizes the pool when the budget or the pixels left to sample change it. Paths in flight past a smaller pool
	// are dropped.
	_applyBudget( pixelCount, unfinishedPixels ) {

		const requested = this._getRequestedSlotCount( unfinishedPixels );
		if ( requested !== this.rayCount ) {

			this._resizePool( requested, pixelCount );

		}

	}

	compileKernels() {

		// including the pool resize's
		super.compileKernels( [
			this.logicKernel,
			this.materialKernel,
			this.countSortKeysKernel,
			this.sortKeyOffsetsKernel,
			this.writeSortedIndicesKernel,
			this.traceRayKernel,
			this.traceShadowRayKernel,
			this.subsurfaceKernel,
			this.queueMediumWalksKernel,
			this.cameraRayKernel,
			this.cameraMediumKernel,
			this.rayDispatchConverter,
			this.shadowDispatchConverter,
			this.mediumDispatchConverter,
			this.zeroDispatchKernel,
			this.populatePixelIndicesKernel,
			this.resetSlotsKernel,
			this.copyRayDataKernel,
			this.pixelQueueRebuildDispatchKernel,
			this.rebuildPixelQueueKernel,
		] );

	}

	*createRenderTask() {

		const {
			maxTransparentBounces,

			logicKernel,
			materialKernel,
			countSortKeysKernel,
			sortKeyOffsetsKernel,
			writeSortedIndicesKernel,
			traceRayKernel,
			traceShadowRayKernel,
			subsurfaceKernel,
			queueMediumWalksKernel,
			cameraRayKernel,
			cameraMediumKernel,
			rayDispatchConverter,
			shadowDispatchConverter,
			mediumDispatchConverter,
			zeroDispatchKernel,
			populatePixelIndicesKernel,
			pixelQueueRebuildDispatchKernel,
			rebuildPixelQueueKernel,
		} = this;

		// a resize resets, recreating this task, so the dimensions and pixel queue hold for its
		// lifetime. The slot pool starts tight, at the budget, and is resized in the loop below.
		const targetDimensions = new Vector2();
		this.getSize( targetDimensions );

		// referenced via "this" since the buffers may be replaced here and in the loop
		this._updatePixelQueue( targetDimensions.x, targetDimensions.y );

		// the populate pass below overwrites whatever the resize carried over
		const pixelCount = targetDimensions.x * targetDimensions.y;
		this._applyBudget( pixelCount, Infinity );

		// reset the trace queues — only their lengths need zeroing
		zeroDispatchKernel.target = this.queueCounters;
		this.dispatch( zeroDispatchKernel, [ QUEUE_COUNTER_COUNT ] );

		zeroDispatchKernel.target = this.pixelQueueInfo;
		this.dispatch( zeroDispatchKernel, [ pixelQueueInfoStruct.getLength() ] );

		// start the path slots in use idle and queue every pixel
		populatePixelIndicesKernel.rayDataStorage = this.rayDataStorage;
		populatePixelIndicesKernel.pixelQueue = this.pixelQueue;
		populatePixelIndicesKernel.frameBudget = Math.min( this.rayCount, pixelCount );
		populatePixelIndicesKernel.targetDimensions.copy( targetDimensions );
		this.dispatch( populatePixelIndicesKernel, populatePixelIndicesKernel.getDispatchSize( targetDimensions.x, targetDimensions.y, 1 ) );

		// the sample count indexes each pixel's sequence, and the global seed gives each render its own without "stableNoise"
		this.globalSeed = this.stableNoise ? 0 : this.globalSeed + 1;
		logicKernel.globalSeed = this.globalSeed;
		materialKernel.globalSeed = this.globalSeed;
		cameraRayKernel.globalSeed = this.globalSeed;
		traceRayKernel.globalSeed = this.globalSeed;
		traceShadowRayKernel.globalSeed = this.globalSeed;
		subsurfaceKernel.globalSeed = this.globalSeed;
		cameraMediumKernel.globalSeed = this.globalSeed;

		// only sort with material graphs, with a key per graph plus one for none. Changing the graphs replaces this task
		const { shadingModel } = materialKernel.context;
		const sortByMaterial = shadingModel.features.isUsed( 'MATERIAL_GRAPHS' );
		const walksMedia = shadingModel.features.isUsed( 'SUBSURFACE' );
		const sortKeyCount = sortByMaterial ? shadingModel.materialGraphs.graphs.length + 1 : 0;
		if ( sortByMaterial && ( ! this.materialSortOffsets || this.materialSortOffsets.count !== sortKeyCount ) ) {

			this.materialSortOffsets?.dispose();
			this.materialSortOffsets = new StorageBufferAttribute( new Uint32Array( sortKeyCount ), 1 );
			this.materialSortOffsets.name = 'Material Sort Offsets';

		}

		// the first iteration queues medium walks before the loop resets the medium queue
		if ( walksMedia ) {

			zeroDispatchKernel.target = this.mediumQueue;
			this.dispatch( zeroDispatchKernel, [ MEDIUM_QUEUE_HEADER ] );

		}

		// the pixels left to sample as of the last measurement, which limit the paths in flight. A reset or rebuild
		// replaces this task, so measurements from before it can't change them
		let unfinishedPixels = Infinity;
		let lastMeasureTime = - Infinity;
		while ( true ) {

			// the iterations that spend the budget over the paths in flight, which the pixels left to sample limit once
			// most have finished. Each still dispatches over every slot, so they're capped
			const activeSlots = Math.max( 1, Math.min( this.rayCount, pixelCount, unfinishedPixels ) );
			const minIterations = this.lowResMode ? this._getPreviewIterations() : 1;
			const budgetIterations = Math.round( this.frameBudget / activeSlots );
			const iter = Math.min( MAX_SAMPLE_ITERATIONS, Math.max( minIterations, budgetIterations ) );

			// the path steps this update runs
			let updateWork = 0;
			for ( let i = 0; i < iter; i ++ ) {

				updateWork += activeSlots;

				// slots past the pixel count never run
				let rayCount = Math.min( this.rayCount, pixelCount );

				// spawn and trace first so Logic resolves a new path's first hit in the same iteration rather than the
				// next one, which can fall in the next update and leaves the low res preview with fewer samples
				// Step 1: spawn camera rays for the slots the last Logic step freed, then find the volumes they start
				// inside of and queue them behind the bounce and shadow rays the last Material step queued
				// TODO: merge these two kernels, which needs one more storage buffer than the limit allows until the
				// queue counters can be dropped
				pixelQueueRebuildDispatchKernel.targetDimensions.copy( targetDimensions );
				this.dispatch( pixelQueueRebuildDispatchKernel, [ 1, 1, 1 ] );

				rebuildPixelQueueKernel.pixelQueue = this.pixelQueue;
				rebuildPixelQueueKernel.sampleCountTarget = this.sampleCountTarget;
				rebuildPixelQueueKernel.maxSamples = this.maxSamples;
				rebuildPixelQueueKernel.targetDimensions.copy( targetDimensions );
				this.dispatch( rebuildPixelQueueKernel, pixelQueueRebuildDispatchKernel.outputDispatch );

				cameraRayKernel.rayDataStorage = this.rayDataStorage;
				cameraRayKernel.pixelQueue = this.pixelQueue;
				cameraRayKernel.sampleCountTarget = this.sampleCountTarget;
				cameraRayKernel.maxSamples = this.maxSamples;
				cameraRayKernel.rayCount = rayCount;
				cameraRayKernel.targetDimensions.copy( targetDimensions );
				this.dispatch( cameraRayKernel, cameraRayKernel.getDispatchSize( rayCount, 1, 1 ) );

				cameraMediumKernel.rayDataStorage = this.rayDataStorage;
				cameraMediumKernel.rayQueue = this.rayQueue;
				cameraMediumKernel.queueCounters = this.queueCounters;
				cameraMediumKernel.rayCount = rayCount;
				cameraMediumKernel.cameraInVolume = Number( this.cameraInVolume );
				this.dispatch( cameraMediumKernel, cameraMediumKernel.getDispatchSize( rayCount, 1, 1 ) );

				// Step 2: convert the queue lengths into indirect dispatch sizes and trace
				rayDispatchConverter.queueCounters = this.queueCounters;
				this.dispatch( rayDispatchConverter, [ 1, 1, 1 ] );

				traceRayKernel.rayQueue = this.rayQueue;
				traceRayKernel.queueCounters = this.queueCounters;
				traceRayKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
				this.dispatch( traceRayKernel, rayDispatchConverter.outputDispatch );

				shadowDispatchConverter.queueCounters = this.queueCounters;
				this.dispatch( shadowDispatchConverter, [ 1, 1, 1 ] );

				traceShadowRayKernel.shadowRayQueue = this.shadowRayQueue;
				traceShadowRayKernel.queueCounters = this.queueCounters;
				traceShadowRayKernel.shadowRayIntersectionsStorage = this.shadowRayIntersectionsStorage;
				this.dispatch( traceShadowRayKernel, shadowDispatchConverter.outputDispatch );

				// Step 3: walk the paths inside media for a capped number of steps
				// only subsurface volumes start walks
				if ( walksMedia ) {

					queueMediumWalksKernel.rayDataStorage = this.rayDataStorage;
					queueMediumWalksKernel.mediumQueue = this.mediumQueue;
					queueMediumWalksKernel.rayCount = rayCount;
					this.dispatch( queueMediumWalksKernel, queueMediumWalksKernel.getDispatchSize( rayCount, 1, 1 ) );

					// the medium queue's length leads it, where the converter reads it as a counter
					mediumDispatchConverter.queueCounters = this.mediumQueue;
					this.dispatch( mediumDispatchConverter, [ 1, 1, 1 ] );

					subsurfaceKernel.rayDataStorage = this.rayDataStorage;
					subsurfaceKernel.mediumQueue = this.mediumQueue;
					subsurfaceKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
					subsurfaceKernel.rayCount = rayCount;
					subsurfaceKernel.maxSubsurfaceBounces = this.maxSubsurfaceBounces;
					subsurfaceKernel.stepsPerPass = this.mediumStepsPerPass;
					this.dispatch( subsurfaceKernel, mediumDispatchConverter.outputDispatch );

				}

				// Step 4: resolve the trace results — accumulate NEE / emission / env, terminate finished paths
				// into the output, and pick the next NEE light for each live path
				logicKernel.outputTarget = this.outputTarget;
				logicKernel.sampleCountTarget = this.sampleCountTarget;
				logicKernel.auxTarget = this.auxTarget ?? this._auxPlaceholder;
				logicKernel.accumulateAux = this.auxTarget ? 1 : 0;
				logicKernel.lowResMode = this.lowResMode ? 1 : 0;
				logicKernel.rayDataStorage = this.rayDataStorage;
				logicKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
				logicKernel.shadowRayIntersectionsStorage = this.shadowRayIntersectionsStorage;
				logicKernel.maxBounces = this.maxBounces;
				logicKernel.rayCount = rayCount;
				this.dispatch( logicKernel, logicKernel.getDispatchSize( rayCount, 1, 1 ) );

				// the trace results are consumed and the queues are reset below, so only the slot state has to
				// survive a resize
				this._applyBudget( pixelCount, unfinishedPixels );
				rayCount = Math.min( this.rayCount, pixelCount );

				const {
					rayDataStorage,
					rayQueue,
					shadowRayQueue,
					queueCounters,
					materialSortIndices,
					materialSortOffsets,
					mediumQueue,
				} = this;

				// Step 5: reset the trace queues for the rays the material step queues
				zeroDispatchKernel.target = queueCounters;
				this.dispatch( zeroDispatchKernel, [ QUEUE_COUNTER_COUNT ] );

				if ( walksMedia ) {

					zeroDispatchKernel.target = mediumQueue;
					this.dispatch( zeroDispatchKernel, [ MEDIUM_QUEUE_HEADER ] );

				}

				// sort the slots by material graph for MaterialKernel
				if ( sortByMaterial ) {

					zeroDispatchKernel.target = materialSortOffsets;
					this.dispatch( zeroDispatchKernel, [ sortKeyCount ] );

					countSortKeysKernel.rayDataStorage = rayDataStorage;
					countSortKeysKernel.materialSortOffsets = materialSortOffsets;
					countSortKeysKernel.rayCount = rayCount;
					this.dispatch( countSortKeysKernel, countSortKeysKernel.getDispatchSize( rayCount, 1, 1 ) );

					sortKeyOffsetsKernel.materialSortOffsets = materialSortOffsets;
					sortKeyOffsetsKernel.keyCount = sortKeyCount;
					this.dispatch( sortKeyOffsetsKernel, [ 1, 1, 1 ] );

					writeSortedIndicesKernel.rayDataStorage = rayDataStorage;
					writeSortedIndicesKernel.materialSortOffsets = materialSortOffsets;
					writeSortedIndicesKernel.materialSortIndices = materialSortIndices;
					writeSortedIndicesKernel.rayCount = rayCount;
					this.dispatch( writeSortedIndicesKernel, writeSortedIndicesKernel.getDispatchSize( rayCount, 1, 1 ) );

				}

				// Step 6: evaluate materials — sample the bsdf, and queue the bounce + shadow rays the next iteration traces
				materialKernel.rayDataStorage = rayDataStorage;
				materialKernel.rayQueue = rayQueue;
				materialKernel.shadowRayQueue = shadowRayQueue;
				materialKernel.queueCounters = queueCounters;
				materialKernel.materialSortIndices = materialSortIndices;
				materialKernel.rayCount = rayCount;
				materialKernel.maxTransparentBounces = maxTransparentBounces;
				materialKernel.maxBounces = this.maxBounces;
				materialKernel.maxFogBounces = this.maxFogBounces;
				this.dispatch( materialKernel, materialKernel.getDispatchSize( rayCount, 1, 1 ) );

			}

			// measure the pixels left to sample every so often
			const now = performance.now();
			if ( now - lastMeasureTime >= SAMPLE_COUNT_READBACK_INTERVAL_MS ) {

				lastMeasureTime = now;
				this.getSampleCountsAsync().then( counts => {

					unfinishedPixels = counts.unfinishedPixels;

				} );

			}

			yield updateWork;

		}

	}

}
