import { Vector2 } from 'three/webgpu';
import { LogicKernel } from './compute/wavefront/LogicKernel.js';
import { MaterialKernel } from './compute/wavefront/MaterialKernel.js';
import { SortByMaterialKernel } from './compute/wavefront/SortByMaterialKernel.js';
import { TraceRayKernel } from './compute/wavefront/TraceRayKernel.js';
import { TraceShadowRayKernel } from './compute/wavefront/TraceShadowRayKernel.js';
import { SubsurfaceKernel } from './compute/wavefront/SubsurfaceKernel.js';
import { QueueMediumWalksKernel } from './compute/wavefront/QueueMediumWalksKernel.js';
import { CameraRayKernel } from './compute/wavefront/CameraRayKernel.js';
import { QueueLengthToDispatchKernel } from './compute/wavefront/QueueLengthToDispatchKernel.js';
import { ResetSlotsKernel } from './compute/wavefront/ResetSlotsKernel.js';
import { PixelQueueRebuildDispatchKernel } from './compute/wavefront/PixelQueueRebuildDispatchKernel.js';
import { RebuildPixelQueueKernel } from './compute/wavefront/RebuildPixelQueueKernel.js';
import { ZeroOutBufferKernel } from './compute/ZeroOutBufferKernel.js';
import { CopyBufferKernel } from './compute/CopyBufferKernel.js';
import { BeginPassKernel } from './compute/wavefront/BeginPassKernel.js';
import { ListSlotsKernel } from './compute/wavefront/ListSlotsKernel.js';
import { SpawnPathsKernel } from './compute/wavefront/SpawnPathsKernel.js';
import {
	rayDataStruct, traceQueuedRayStruct, intersectionResultStruct, shadowTraceResultStruct,
	RAY_QUEUE_HEADER, MEDIUM_QUEUE_HEADER, PIXEL_QUEUE_HEADER, SLOT_LISTS_HEADER, SHADE_LIST_LENGTH, SLOT_LIST_COUNT,
} from './compute/wavefront/structs.js';
import { PathTracerBackend } from './PathTracerBackend.js';
import { GPUStorageBufferAttribute } from './GPUStorageBufferAttribute.js';
import { FILTER_GLOSSY_DISABLED } from './nodes/material.wgsl.js';

// set the buffers to the max possible size supported by default (128MB)
// TODO: this can be increased based on platform.
const MAX_BUFFER_SIZE = 134217728;

// the persistent path-slot pool is sized off the ray data struct; every other per-slot buffer
// ( queues, intersections ) is sized to the same count so a full pool can never overflow them
const MAX_RAY_DATA_COUNT = Math.floor( MAX_BUFFER_SIZE / ( rayDataStruct.getLength() * 4 ) );

const LOW_RES_ITERATIONS = 4;

const MAX_SAMPLE_ITERATIONS = 32;

const SAMPLE_COUNT_READBACK_INTERVAL_MS = 250;

// the share of the slots that must be free before new paths start together. Cycles waits for 3 / 4, which measured
// slower here than half
const SPAWN_FREE_SHARE = 0.5;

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

		// append-only trace queues, each with its length ahead of the rays
		this.rayQueue = null;
		this.shadowRayQueue = null;

		// the slots LogicKernel and MaterialKernel run over
		this.slotLists = null;

		// the slot indices sorted by material graph, and the offset of each graph in them
		this.materialSortIndices = null;
		this.materialSortOffsets = null;

		// per-queue-slot trace results, indexed by the ray's position in its queue. The ray results also
		// hold the hits of medium walks, filled from the back
		this.rayIntersectionsStorage = null;
		this.shadowRayIntersectionsStorage = null;

		// the slots walking a medium this pass
		this.mediumQueue = null;

		// pixel indices waiting for a free path slot, sized to the resolution, with the queue's counters ahead of them
		this.pixelQueue = null;

		// kernels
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
		this.rayDispatchConverter = new QueueLengthToDispatchKernel().setWorkgroupSize( 1, 1, 1 );
		this.shadowDispatchConverter = new QueueLengthToDispatchKernel().setWorkgroupSize( 1, 1, 1 );
		this.mediumDispatchConverter = new QueueLengthToDispatchKernel().setWorkgroupSize( 1, 1, 1 );

		// fill the slot lists and size the dispatches over them
		this.beginPassKernel = new BeginPassKernel().setWorkgroupSize( 1, 1, 1 );
		this.shadeDispatchConverter = new QueueLengthToDispatchKernel( SHADE_LIST_LENGTH ).setWorkgroupSize( 1, 1, 1 );
		this.listSlotsKernel = new ListSlotsKernel().setWorkgroupSize( 64, 1, 1 );
		this.spawnPathsKernel = new SpawnPathsKernel().setWorkgroupSize( 1, 1, 1 );

		// pool resizing: carry live slots into a reallocated pool and idle the rest
		this.resetSlotsKernel = new ResetSlotsKernel().setWorkgroupSize( 64, 1, 1 );
		this.copyRayDataKernel = new CopyBufferKernel( rayDataStruct ).setWorkgroupSize( 64, 1, 1 );

		// rebuilds the pixel queue after each pass through it
		this.pixelQueueRebuildDispatchKernel = new PixelQueueRebuildDispatchKernel( 8 ).setWorkgroupSize( 1, 1, 1 );
		this.rebuildPixelQueueKernel = new RebuildPixelQueueKernel().setWorkgroupSize( 8, 8, 1 );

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
		this.reset();

	}

	setRandom( random ) {

		this.logicKernel.context.random = random;
		this.materialKernel.context.random = random;
		this.cameraRayKernel.context.random = random;
		this.traceRayKernel.context.random = random;
		this.traceShadowRayKernel.context.random = random;
		this.subsurfaceKernel.context.random = random;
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
		this.cameraRayKernel.context.shadingModel = shadingModel;
		this.logicKernel.context.shadingModel = shadingModel;
		this.rebuild();

	}

	setCameraUniforms( cameraUniforms ) {

		this.logicKernel.context.camera = cameraUniforms;
		this.materialKernel.context.camera = cameraUniforms;
		this.traceRayKernel.context.camera = cameraUniforms;
		this.traceShadowRayKernel.context.camera = cameraUniforms;
		this.subsurfaceKernel.context.camera = cameraUniforms;
		this.cameraRayKernel.context.camera = cameraUniforms;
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
		this.slotLists?.dispose();
		this.materialSortIndices?.dispose();
		this.materialSortOffsets?.dispose();
		this.rayIntersectionsStorage?.dispose();
		this.shadowRayIntersectionsStorage?.dispose();
		this.mediumQueue?.dispose();
		this.pixelQueue?.dispose();

		// TODO: the dispatch converters own their indirect dispatch buffers, they should dispose of them themselves
		this.rayDispatchConverter.outputDispatch.dispose();
		this.shadowDispatchConverter.outputDispatch.dispose();
		this.mediumDispatchConverter.outputDispatch.dispose();
		this.beginPassKernel.outputDispatch.dispose();
		this.shadeDispatchConverter.outputDispatch.dispose();
		this.spawnPathsKernel.outputDispatch.dispose();
		this.pixelQueueRebuildDispatchKernel.outputDispatch.dispose();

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
		this.rayDispatchConverter.dispose();
		this.shadowDispatchConverter.dispose();
		this.mediumDispatchConverter.dispose();
		this.beginPassKernel.dispose();
		this.shadeDispatchConverter.dispose();
		this.listSlotsKernel.dispose();
		this.spawnPathsKernel.dispose();
		this.resetSlotsKernel.dispose();
		this.copyRayDataKernel.dispose();
		this.zeroDispatchKernel.dispose();
		this.pixelQueueRebuildDispatchKernel.dispose();
		this.rebuildPixelQueueKernel.dispose();

	}

	// The queue is sized to the pixel count so it can hold every pixel. A low res preview keeps a larger
	// queue rather than reallocate it on every switch to and from full resolution.
	_updatePixelQueue( width, height ) {

		const size = PIXEL_QUEUE_HEADER + Math.max( width * height, 1 );
		const length = this.pixelQueue ? this.pixelQueue.array.length : 0;
		if ( length < size || ( length !== size && ! this.lowResMode ) ) {

			this.pixelQueue?.dispose();
			this.pixelQueue = new GPUStorageBufferAttribute( size, 1 );
			this.pixelQueue.name = 'Pixel Queue';

			// three rebinds a swapped buffer, so the kernels keep their compiled pipelines
			this.cameraRayKernel.pixelQueue = this.pixelQueue;
			this.pixelQueueRebuildDispatchKernel.pixelQueue = this.pixelQueue;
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

		const rayDataStorage = new GPUStorageBufferAttribute( count, rayDataStruct.getLength() );
		rayDataStorage.name = 'Ray Data';

		const rayQueueSize = RAY_QUEUE_HEADER + count * traceQueuedRayStruct.getLength();
		const rayQueue = new GPUStorageBufferAttribute( rayQueueSize, 1 );
		rayQueue.name = 'Ray Queue';

		const shadowRayQueue = new GPUStorageBufferAttribute( rayQueueSize, 1 );
		shadowRayQueue.name = 'Shadow Ray Queue';

		// Traced rays fill the results from the front at their queue index, and SubsurfaceKernel fills them from the
		// back with the hits of medium walks. In a round each path slot either queues one ray or walks a medium,
		// never both, so the two ranges together never exceed the slot count and can't overlap
		const rayIntersectionsStorage = new GPUStorageBufferAttribute( count, intersectionResultStruct.getLength() );
		rayIntersectionsStorage.name = 'Ray Intersections';

		const shadowRayIntersectionsStorage = new GPUStorageBufferAttribute( count, shadowTraceResultStruct.getLength() );
		shadowRayIntersectionsStorage.name = 'Shadow Ray Intersections';

		const materialSortIndices = new GPUStorageBufferAttribute( count, 1 );
		materialSortIndices.name = 'Material Sort Indices';

		const mediumQueueSize = MEDIUM_QUEUE_HEADER + count;
		const mediumQueue = new GPUStorageBufferAttribute( mediumQueueSize, 1 );
		mediumQueue.name = 'Medium Queue';

		const slotListsSize = SLOT_LISTS_HEADER + SLOT_LIST_COUNT * count;
		const slotLists = new GPUStorageBufferAttribute( slotListsSize, 1 );
		slotLists.name = 'Slot Lists';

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
		this.slotLists?.dispose();

		this.rayDataStorage = rayDataStorage;
		this.slotLists = slotLists;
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

		this._listSlots( pixelCount );

	}

	// refills the slot lists after a pool resize
	_listSlots( pixelCount ) {

		const { zeroDispatchKernel, listSlotsKernel } = this;
		const active = Math.min( this.rayCount, pixelCount );

		zeroDispatchKernel.target = this.slotLists;
		this.dispatch( zeroDispatchKernel, [ SLOT_LISTS_HEADER ] );

		listSlotsKernel.rayDataStorage = this.rayDataStorage;
		listSlotsKernel.slotLists = this.slotLists;
		listSlotsKernel.rayCount = active;
		this.dispatch( listSlotsKernel, listSlotsKernel.getDispatchSize( active, 1, 1 ) );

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
			this.rayDispatchConverter,
			this.shadowDispatchConverter,
			this.mediumDispatchConverter,
			this.beginPassKernel,
			this.shadeDispatchConverter,
			this.listSlotsKernel,
			this.spawnPathsKernel,
			this.zeroDispatchKernel,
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
			rayDispatchConverter,
			shadowDispatchConverter,
			mediumDispatchConverter,
			beginPassKernel,
			shadeDispatchConverter,
			spawnPathsKernel,
			zeroDispatchKernel,
			pixelQueueRebuildDispatchKernel,
			rebuildPixelQueueKernel,
		} = this;

		// a resize resets, recreating this task, so the dimensions and pixel queue hold for its
		// lifetime. The slot pool starts tight, at the budget, and is resized in the loop below.
		const targetDimensions = new Vector2();
		this.getSize( targetDimensions );

		// referenced via "this" since the buffers may be replaced here and in the loop
		this._updatePixelQueue( targetDimensions.x, targetDimensions.y );

		// the first pass below overwrites whatever the resize carried over
		const pixelCount = targetDimensions.x * targetDimensions.y;
		this._applyBudget( pixelCount, Infinity );

		// empty the pixel queue, whose counters lead it
		zeroDispatchKernel.target = this.pixelQueue;
		this.dispatch( zeroDispatchKernel, [ PIXEL_QUEUE_HEADER ] );

		// empty the trace queues of the last task's rays
		zeroDispatchKernel.target = this.rayQueue;
		this.dispatch( zeroDispatchKernel, [ RAY_QUEUE_HEADER ] );

		zeroDispatchKernel.target = this.shadowRayQueue;
		this.dispatch( zeroDispatchKernel, [ RAY_QUEUE_HEADER ] );

		// empty the slot lists
		zeroDispatchKernel.target = this.slotLists;
		this.dispatch( zeroDispatchKernel, [ SLOT_LISTS_HEADER ] );

		// the sample count indexes each pixel's sequence, and the global seed gives each render its own without "stableNoise"
		this.globalSeed = this.stableNoise ? 0 : this.globalSeed + 1;
		logicKernel.globalSeed = this.globalSeed;
		materialKernel.globalSeed = this.globalSeed;
		cameraRayKernel.globalSeed = this.globalSeed;
		traceRayKernel.globalSeed = this.globalSeed;
		traceShadowRayKernel.globalSeed = this.globalSeed;
		subsurfaceKernel.globalSeed = this.globalSeed;

		// only sort with material graphs, with a key per graph plus one for none. Changing the graphs replaces this task
		const { shadingModel } = materialKernel.context;
		const sortByMaterial = shadingModel.features.isUsed( 'MATERIAL_GRAPHS' );
		const walksMedia = shadingModel.features.isUsed( 'SUBSURFACE' );
		const sortKeyCount = sortByMaterial ? shadingModel.materialGraphs.graphs.length + 1 : 0;
		if ( sortByMaterial && ( ! this.materialSortOffsets || this.materialSortOffsets.count !== sortKeyCount ) ) {

			this.materialSortOffsets?.dispose();
			this.materialSortOffsets = new GPUStorageBufferAttribute( sortKeyCount, 1 );
			this.materialSortOffsets.name = 'Material Sort Offsets';

		}

		// the pixels left to sample as of the last measurement, which limit the paths in flight. A reset or rebuild
		// replaces this task, so measurements from before it can't change them
		let unfinishedPixels = Infinity;
		let lastMeasureTime = - Infinity;

		// the first pass starts each slot on the pixel at its index, and the later ones take pixels from the queue
		let firstPass = true;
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

				// The pass starts new paths and traces before LogicKernel, so the first pass after a reset resolves its
				// camera rays and the last pass before one has no traces to drop. The slots in use as the pass begins,
				// before LogicKernel resizes the pool
				const spawnCount = Math.min( this.rayCount, pixelCount );

				// rebuild the pixel queue once the slots have popped all of it
				if ( ! firstPass ) {

					pixelQueueRebuildDispatchKernel.targetDimensions.copy( targetDimensions );
					this.dispatch( pixelQueueRebuildDispatchKernel, [ 1, 1, 1 ] );

					rebuildPixelQueueKernel.pixelQueue = this.pixelQueue;
					rebuildPixelQueueKernel.sampleCountTarget = this.sampleCountTarget;
					rebuildPixelQueueKernel.maxSamples = this.maxSamples;
					rebuildPixelQueueKernel.targetDimensions.copy( targetDimensions );
					this.dispatch( rebuildPixelQueueKernel, pixelQueueRebuildDispatchKernel.outputDispatch );

				}

				// spawn camera rays for the freed slots, find the volumes they start inside of and queue them
				cameraRayKernel.rayDataStorage = this.rayDataStorage;
				cameraRayKernel.pixelQueue = this.pixelQueue;
				cameraRayKernel.rayQueue = this.rayQueue;
				cameraRayKernel.slotLists = this.slotLists;
				cameraRayKernel.sampleCountTarget = this.sampleCountTarget;
				cameraRayKernel.maxSamples = this.maxSamples;
				cameraRayKernel.rayCount = spawnCount;
				cameraRayKernel.cameraInVolume = Number( this.cameraInVolume );
				cameraRayKernel.firstPass = Number( firstPass );
				cameraRayKernel.targetDimensions.copy( targetDimensions );

				// new paths start once half the slots are free. The first pass of an update always starts them, so the
				// slots left idle when the pixels ran out start again
				spawnPathsKernel.slotLists = this.slotLists;
				spawnPathsKernel.rayCount = spawnCount;
				spawnPathsKernel.minFreeSlots = i > 0 ? Math.floor( spawnCount * SPAWN_FREE_SHARE ) : 0;
				this.dispatch( spawnPathsKernel, [ 1, 1, 1 ] );
				this.dispatch( cameraRayKernel, spawnPathsKernel.outputDispatch );
				firstPass = false;

				// Step 1: convert the queue lengths into indirect dispatch sizes and trace
				rayDispatchConverter.queue = this.rayQueue;
				this.dispatch( rayDispatchConverter, [ 1, 1, 1 ] );

				traceRayKernel.rayQueue = this.rayQueue;
				traceRayKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
				this.dispatch( traceRayKernel, rayDispatchConverter.outputDispatch );

				shadowDispatchConverter.queue = this.shadowRayQueue;
				this.dispatch( shadowDispatchConverter, [ 1, 1, 1 ] );

				traceShadowRayKernel.shadowRayQueue = this.shadowRayQueue;
				traceShadowRayKernel.shadowRayIntersectionsStorage = this.shadowRayIntersectionsStorage;
				this.dispatch( traceShadowRayKernel, shadowDispatchConverter.outputDispatch );

				// Step 2: walk the paths inside media for a capped number of steps
				// only subsurface volumes start walks
				if ( walksMedia ) {

					queueMediumWalksKernel.rayDataStorage = this.rayDataStorage;
					queueMediumWalksKernel.mediumQueue = this.mediumQueue;
					queueMediumWalksKernel.slotLists = this.slotLists;

					shadeDispatchConverter.queue = this.slotLists;
					this.dispatch( shadeDispatchConverter, [ 1, 1, 1 ] );
					this.dispatch( queueMediumWalksKernel, shadeDispatchConverter.outputDispatch );

					mediumDispatchConverter.queue = this.mediumQueue;
					this.dispatch( mediumDispatchConverter, [ 1, 1, 1 ] );

					subsurfaceKernel.rayDataStorage = this.rayDataStorage;
					subsurfaceKernel.mediumQueue = this.mediumQueue;
					subsurfaceKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
					subsurfaceKernel.rayCount = spawnCount;
					subsurfaceKernel.maxSubsurfaceBounces = this.maxSubsurfaceBounces;
					subsurfaceKernel.stepsPerPass = this.mediumStepsPerPass;
					this.dispatch( subsurfaceKernel, mediumDispatchConverter.outputDispatch );

				}

				logicKernel.outputTarget = this.outputTarget;
				logicKernel.sampleCountTarget = this.sampleCountTarget;
				logicKernel.auxTarget = this.auxTarget ?? this._auxPlaceholder;
				logicKernel.accumulateAux = this.auxTarget ? 1 : 0;
				logicKernel.lowResMode = this.lowResMode ? 1 : 0;

				// Step 3: resolve the trace results — accumulate NEE / emission / env, terminate
				// finished paths into the output, and pick the next NEE light for each live path
				logicKernel.rayDataStorage = this.rayDataStorage;
				logicKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
				logicKernel.shadowRayIntersectionsStorage = this.shadowRayIntersectionsStorage;
				logicKernel.maxBounces = this.maxBounces;
				logicKernel.slotLists = this.slotLists;

				// runs over the traced list and fills the shade list
				beginPassKernel.slotLists = this.slotLists;
				this.dispatch( beginPassKernel, [ 1, 1, 1 ] );
				this.dispatch( logicKernel, beginPassKernel.outputDispatch );

				// the trace results are consumed, so only the slot state has to survive a resize
				this._applyBudget( pixelCount, unfinishedPixels );

				const {
					rayDataStorage,
					rayQueue,
					shadowRayQueue,
					slotLists,
					materialSortIndices,
					materialSortOffsets,
					mediumQueue,
				} = this;

				// Step 4: reset the trace queues for the next pass's population, only their lengths need zeroing
				zeroDispatchKernel.target = rayQueue;
				this.dispatch( zeroDispatchKernel, [ RAY_QUEUE_HEADER ] );

				zeroDispatchKernel.target = shadowRayQueue;
				this.dispatch( zeroDispatchKernel, [ RAY_QUEUE_HEADER ] );

				if ( walksMedia ) {

					zeroDispatchKernel.target = mediumQueue;
					this.dispatch( zeroDispatchKernel, [ MEDIUM_QUEUE_HEADER ] );

				}

				// the material sort and MaterialKernel run over the shade list
				shadeDispatchConverter.queue = slotLists;
				this.dispatch( shadeDispatchConverter, [ 1, 1, 1 ] );
				const shadeDispatch = shadeDispatchConverter.outputDispatch;

				// sort the slots by material graph for MaterialKernel
				if ( sortByMaterial ) {

					zeroDispatchKernel.target = materialSortOffsets;
					this.dispatch( zeroDispatchKernel, [ sortKeyCount ] );

					countSortKeysKernel.rayDataStorage = rayDataStorage;
					countSortKeysKernel.materialSortOffsets = materialSortOffsets;
					countSortKeysKernel.slotLists = slotLists;
					this.dispatch( countSortKeysKernel, shadeDispatch );

					sortKeyOffsetsKernel.materialSortOffsets = materialSortOffsets;
					sortKeyOffsetsKernel.keyCount = sortKeyCount;
					this.dispatch( sortKeyOffsetsKernel, [ 1, 1, 1 ] );

					writeSortedIndicesKernel.rayDataStorage = rayDataStorage;
					writeSortedIndicesKernel.materialSortOffsets = materialSortOffsets;
					writeSortedIndicesKernel.materialSortIndices = materialSortIndices;
					writeSortedIndicesKernel.slotLists = slotLists;
					this.dispatch( writeSortedIndicesKernel, shadeDispatch );

				}

				// Step 5: evaluate materials — sample the bsdf, and enqueue the bounce + shadow rays for the next pass, which
				// may be in the next update
				materialKernel.rayDataStorage = rayDataStorage;
				materialKernel.rayQueue = rayQueue;
				materialKernel.shadowRayQueue = shadowRayQueue;
				materialKernel.slotLists = slotLists;
				materialKernel.materialSortIndices = materialSortIndices;
				materialKernel.maxTransparentBounces = maxTransparentBounces;
				materialKernel.maxDiffuseBounces = this.maxDiffuseBounces;
				materialKernel.maxGlossyBounces = this.maxGlossyBounces;
				materialKernel.maxTransmissiveBounces = this.maxTransmissiveBounces;
				materialKernel.maxBounces = this.maxBounces;
				materialKernel.maxFogBounces = this.maxFogBounces;
				this.dispatch( materialKernel, shadeDispatch );

			}

			// measure the pixels left to sample every so often
			const now = performance.now();
			if ( now - lastMeasureTime >= SAMPLE_COUNT_READBACK_INTERVAL_MS ) {

				lastMeasureTime = now;
				this.getSampleCountsAsync().then( counts => {

					unfinishedPixels = counts.unfinishedPixels;

				} ).catch( error => {

					// aborted if the device is destroyed or lost first, as in "WebGPUPathTracer._measureSamples"
					if ( error.name !== 'AbortError' ) {

						throw error;

					}

				} );

			}

			yield updateWork;

		}

	}

}
