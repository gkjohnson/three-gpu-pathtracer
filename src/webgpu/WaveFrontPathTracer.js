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
import { QueueLengthToDispatchKernel } from './compute/wavefront/QueueLengthToDispatchKernel.js';
import { ResetSlotsKernel } from './compute/wavefront/ResetSlotsKernel.js';
import { PixelQueueRebuildDispatchKernel } from './compute/wavefront/PixelQueueRebuildDispatchKernel.js';
import { RebuildPixelQueueKernel } from './compute/wavefront/RebuildPixelQueueKernel.js';
import { ZeroOutBufferKernel } from './compute/ZeroOutBufferKernel.js';
import { CopyBufferKernel } from './compute/CopyBufferKernel.js';
import {
	rayDataStruct, traceQueuedRayStruct, intersectionResultStruct, shadowTraceResultStruct,
	RAY_QUEUE_HEADER, MEDIUM_QUEUE_HEADER, PIXEL_QUEUE_HEADER,
} from './compute/wavefront/structs.js';
import { PathTracerBackend } from './PathTracerBackend.js';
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
		this.rayDispatchConverter = new QueueLengthToDispatchKernel().setWorkgroupSize( 1, 1, 1 );
		this.shadowDispatchConverter = new QueueLengthToDispatchKernel().setWorkgroupSize( 1, 1, 1 );
		this.mediumDispatchConverter = new QueueLengthToDispatchKernel().setWorkgroupSize( 1, 1, 1 );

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

		const size = PIXEL_QUEUE_HEADER + Math.max( width * height, 1 );
		const length = this.pixelQueue ? this.pixelQueue.array.length : 0;
		if ( length < size || ( length !== size && ! this.lowResMode ) ) {

			this.pixelQueue?.dispose();
			this.pixelQueue = new StorageBufferAttribute( new Uint32Array( size ), size );
			this.pixelQueue.name = 'Pixel Queue';

			// three rebinds a swapped buffer, so the kernels keep their compiled pipelines
			this.cameraRayKernel.pixelQueue = this.pixelQueue;
			this.populatePixelIndicesKernel.pixelQueue = this.pixelQueue;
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

		const rayDataStorage = new StorageBufferAttribute( count, rayDataStruct.getLength() );
		rayDataStorage.name = 'Ray Data';

		const rayQueueSize = RAY_QUEUE_HEADER + count * traceQueuedRayStruct.getLength();
		const rayQueue = new StorageBufferAttribute( new Uint32Array( rayQueueSize ), rayQueueSize );
		rayQueue.name = 'Ray Queue';

		const shadowRayQueue = new StorageBufferAttribute( new Uint32Array( rayQueueSize ), rayQueueSize );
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

		// every slot starts over below, whatever the resize carried over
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

		// With a slot for every pixel, as in most previews, the first pass fills the slots in order and skips the queue.
		// Otherwise start the path slots in use idle and queue every pixel
		let fillSlots = this.rayCount >= pixelCount;
		if ( ! fillSlots ) {

			populatePixelIndicesKernel.rayDataStorage = this.rayDataStorage;
			populatePixelIndicesKernel.pixelQueue = this.pixelQueue;
			populatePixelIndicesKernel.frameBudget = Math.min( this.rayCount, pixelCount );
			populatePixelIndicesKernel.targetDimensions.copy( targetDimensions );
			this.dispatch( populatePixelIndicesKernel, populatePixelIndicesKernel.getDispatchSize( targetDimensions.x, targetDimensions.y, 1 ) );

		}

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
			this.materialSortOffsets = new StorageBufferAttribute( new Uint32Array( sortKeyCount ), 1 );
			this.materialSortOffsets.name = 'Material Sort Offsets';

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

				// The pass starts new paths and traces before LogicKernel, so the first pass after a reset resolves its
				// camera rays and the last pass before one has no traces to drop. The slots in use as the pass begins,
				// before LogicKernel resizes the pool
				const spawnCount = Math.min( this.rayCount, pixelCount );

				// rebuild the pixel queue once the slots have popped all of it
				if ( ! fillSlots ) {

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
				cameraRayKernel.sampleCountTarget = this.sampleCountTarget;
				cameraRayKernel.maxSamples = this.maxSamples;
				cameraRayKernel.rayCount = spawnCount;
				cameraRayKernel.cameraInVolume = Number( this.cameraInVolume );
				cameraRayKernel.fillSlots = Number( fillSlots );
				cameraRayKernel.targetDimensions.copy( targetDimensions );
				this.dispatch( cameraRayKernel, cameraRayKernel.getDispatchSize( spawnCount, 1, 1 ) );
				fillSlots = false;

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
					queueMediumWalksKernel.rayCount = spawnCount;
					this.dispatch( queueMediumWalksKernel, queueMediumWalksKernel.getDispatchSize( spawnCount, 1, 1 ) );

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
				logicKernel.rayCount = spawnCount;
				this.dispatch( logicKernel, logicKernel.getDispatchSize( spawnCount, 1, 1 ) );

				// the trace results are consumed, so only the slot state has to survive a resize
				this._applyBudget( pixelCount, unfinishedPixels );

				const {
					rayDataStorage,
					rayQueue,
					shadowRayQueue,
					materialSortIndices,
					materialSortOffsets,
					mediumQueue,
				} = this;

				// slots past the pixel count never run
				const rayCount = Math.min( this.rayCount, pixelCount );

				// Step 4: reset the trace queues for the next pass's population, only their lengths need zeroing
				zeroDispatchKernel.target = rayQueue;
				this.dispatch( zeroDispatchKernel, [ RAY_QUEUE_HEADER ] );

				zeroDispatchKernel.target = shadowRayQueue;
				this.dispatch( zeroDispatchKernel, [ RAY_QUEUE_HEADER ] );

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

				// Step 5: evaluate materials — sample the bsdf, and enqueue the bounce + shadow rays for the next pass, which
				// may be in the next update
				materialKernel.rayDataStorage = rayDataStorage;
				materialKernel.rayQueue = rayQueue;
				materialKernel.shadowRayQueue = shadowRayQueue;
				materialKernel.materialSortIndices = materialSortIndices;
				materialKernel.rayCount = rayCount;
				materialKernel.maxTransparentBounces = maxTransparentBounces;
				materialKernel.maxDiffuseBounces = this.maxDiffuseBounces;
				materialKernel.maxGlossyBounces = this.maxGlossyBounces;
				materialKernel.maxTransmissiveBounces = this.maxTransmissiveBounces;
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
