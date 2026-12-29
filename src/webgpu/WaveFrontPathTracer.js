import { Vector2 } from 'three/webgpu';
import { LogicKernel } from './compute/wavefront/LogicKernel.js';
import { LightCacheKernel } from './compute/wavefront/LightCacheKernel.js';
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
import {
	rayDataStruct, traceQueuedRayStruct, queuedShadowRayStruct, intersectionResultStruct,
	RAY_QUEUE_HEADER, MEDIUM_QUEUE_HEADER, PIXEL_QUEUE_HEADER, SLOT_LISTS_HEADER, SHADE_LIST_LENGTH, SLOT_LIST_COUNT,
} from './compute/wavefront/structs.js';
import { PathTracerBackend } from './PathTracerBackend.js';
import { GPUStorageBufferAttribute } from './GPUStorageBufferAttribute.js';
import { lightCacheRecordStruct, MAX_CACHE_SURFACES } from './nodes/structs.wgsl.js';

// set the buffers to the max possible size supported by default (128MB)
// TODO: this can be increased based on platform.
const MAX_BUFFER_SIZE = 134217728;

const LOW_RES_ITERATIONS = 4;

const MAX_SAMPLE_ITERATIONS = 32;

const SAMPLE_COUNT_READBACK_INTERVAL_MS = 250;

export class WaveFrontPathTracer extends PathTracerBackend {

	constructor( renderer, context ) {

		super( renderer, context );

		// options
		this.globalSeed = 0;

		// scatter events a medium walk takes per pass
		this.mediumStepsPerPass = 16;

		// The path slot pool, sized to the frame budget and resized in the render loop as the budget
		// changes. Every per-slot buffer is allocated to the same count so a full pool can never
		// overflow them.
		this.rayCount = 0;

		// the most slots that fit in a buffer, which depends on the features in use
		this.maxRayCount = 0;

		// persistent per-path state, one slot per in-flight path
		this.rayDataStorage = null;

		// append-only trace queues, each with its length ahead of the rays
		this.rayQueue = null;
		this.shadowRayQueue = null;

		// the slots LogicKernel and MaterialKernel run over
		this.slotLists = null;

		// the offset of each material graph in the slot list sorted by them
		this.materialSortOffsets = null;

		// the trace results, indexed by the ray's position in its queue. They also hold the hits of medium
		// walks, filled from the back
		this.rayIntersectionsStorage = null;

		// where each path stores its light in the light cache, if there is one
		this.lightCacheRecords = null;

		// the slots walking a medium this pass
		this.mediumQueue = null;

		// pixel indices waiting for a free path slot, sized to the resolution, with the queue's counters ahead of them
		this.pixelQueue = null;

		// kernels
		this.logicKernel = new LogicKernel().setWorkgroupSize( 64, 1, 1 );
		this.lightCacheKernel = new LightCacheKernel().setWorkgroupSize( 64, 1, 1 );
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

		// pool resizing: carry live slots into a reallocated pool and idle the rest
		this.resetSlotsKernel = new ResetSlotsKernel().setWorkgroupSize( 64, 1, 1 );
		this.copyRayDataKernel = new CopyBufferKernel( rayDataStruct ).setWorkgroupSize( 64, 1, 1 );

		// rebuilds the pixel queue after each pass through it
		this.pixelQueueRebuildDispatchKernel = new PixelQueueRebuildDispatchKernel( 8 ).setWorkgroupSize( 1, 1, 1 );
		this.rebuildPixelQueueKernel = new RebuildPixelQueueKernel().setWorkgroupSize( 8, 8, 1 );

		// clear kernels
		this.zeroDispatchKernel = new ZeroOutBufferKernel().setWorkgroupSize( 1, 1, 1 );

		this.kernels = [
			this.logicKernel,
			this.lightCacheKernel,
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
			this.zeroDispatchKernel,
			this.resetSlotsKernel,
			this.copyRayDataKernel,
			this.pixelQueueRebuildDispatchKernel,
			this.rebuildPixelQueueKernel,
		];
		this.kernels.forEach( kernel => kernel.context = context );

	}

	rebuild() {

		super.rebuild();

		// the features in use set what a slot holds, so the pool starts over
		this.rayCount = 0;
		this.maxRayCount = Math.floor( MAX_BUFFER_SIZE / ( rayDataStruct.getLength( this.context ) * 4 ) );

	}

	dispose() {

		super.dispose();

		this.rayDataStorage?.dispose();
		this.rayQueue?.dispose();
		this.shadowRayQueue?.dispose();
		this.slotLists?.dispose();
		this.materialSortOffsets?.dispose();
		this.rayIntersectionsStorage?.dispose();
		this.lightCacheRecords?.dispose();
		this.mediumQueue?.dispose();
		this.pixelQueue?.dispose();

		// TODO: the dispatch converters own their indirect dispatch buffers, they should dispose of them themselves
		this.rayDispatchConverter.outputDispatch.dispose();
		this.shadowDispatchConverter.outputDispatch.dispose();
		this.mediumDispatchConverter.outputDispatch.dispose();
		this.beginPassKernel.outputDispatch.dispose();
		this.shadeDispatchConverter.outputDispatch.dispose();
		this.pixelQueueRebuildDispatchKernel.outputDispatch.dispose();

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
	// the slots in use, up to the pixel count, hold pixels. The trace queues only live within a
	// frame, so they start empty.
	_resizePool( count, pixelCount ) {

		const { resetSlotsKernel, copyRayDataKernel, context } = this;
		const previousCount = this.rayCount;
		const previousActive = Math.min( previousCount, pixelCount );
		const active = Math.min( count, pixelCount );

		resetSlotsKernel.sampleCountTarget = this.sampleCountTarget;
		if ( active < previousActive ) {

			resetSlotsKernel.rayDataStorage = this.rayDataStorage;
			resetSlotsKernel.start = active;
			resetSlotsKernel.end = previousActive;
			resetSlotsKernel.addingSlots = false;
			this.renderer.compute( resetSlotsKernel.kernel, resetSlotsKernel.getDispatchSize( previousActive - active, 1, 1 ) );

		}

		const rayDataStorage = new GPUStorageBufferAttribute( count, rayDataStruct.getLength( context ) );
		rayDataStorage.name = 'Ray Data';

		const rayQueueSize = RAY_QUEUE_HEADER + count * traceQueuedRayStruct.getLength();
		const rayQueue = new GPUStorageBufferAttribute( rayQueueSize, 1 );
		rayQueue.name = 'Ray Queue';

		const shadowRayQueueSize = RAY_QUEUE_HEADER + count * queuedShadowRayStruct.getLength( context );
		const shadowRayQueue = new GPUStorageBufferAttribute( shadowRayQueueSize, 1 );
		shadowRayQueue.name = 'Shadow Ray Queue';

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
			this.renderer.compute( copyRayDataKernel.kernel, copyRayDataKernel.getDispatchSize( copyCount, 1, 1 ) );

		}

		this.rayDataStorage?.dispose();
		this.rayQueue?.dispose();
		this.shadowRayQueue?.dispose();
		this.mediumQueue?.dispose();
		this.slotLists?.dispose();

		this.rayDataStorage = rayDataStorage;
		this.slotLists = slotLists;
		this.rayQueue = rayQueue;
		this.shadowRayQueue = shadowRayQueue;
		this.mediumQueue = mediumQueue;
		this.rayCount = count;

		if ( active > previousActive ) {

			resetSlotsKernel.rayDataStorage = rayDataStorage;
			resetSlotsKernel.start = previousActive;
			resetSlotsKernel.end = active;
			resetSlotsKernel.addingSlots = true;
			this.renderer.compute( resetSlotsKernel.kernel, resetSlotsKernel.getDispatchSize( active - previousActive, 1, 1 ) );

		}

		this._listSlots( pixelCount );

	}

	// Sizes the trace results to the pool. Traced rays fill them from the front at their queue index, and SubsurfaceKernel
	// fills them from the back with the hits of medium walks. In a round each path slot either queues one ray or walks a
	// medium, never both, so the two ranges together never exceed the slot count and can't overlap
	_updateTraceResults() {

		const count = this.rayCount;
		if ( this.rayIntersectionsStorage?.count !== count ) {

			this.rayIntersectionsStorage?.dispose();
			this.rayIntersectionsStorage = new GPUStorageBufferAttribute( count, intersectionResultStruct.getLength() );
			this.rayIntersectionsStorage.name = 'Ray Intersections';

		}

	}

	// Sizes the light cache records to the pool. Paths in flight lose theirs, which only skips storing their light
	_updateLightCacheRecords() {

		const count = this.rayCount * MAX_CACHE_SURFACES;
		if ( this.lightCacheRecords?.count !== count ) {

			this.lightCacheRecords?.dispose();
			this.lightCacheRecords = new GPUStorageBufferAttribute( count, lightCacheRecordStruct.getLength() );
			this.lightCacheRecords.name = 'Light Cache Records';

		}

	}

	// refills the slot lists after a pool resize
	_listSlots( pixelCount ) {

		const { zeroDispatchKernel, listSlotsKernel } = this;
		const active = Math.min( this.rayCount, pixelCount );

		zeroDispatchKernel.target = this.slotLists;
		this.renderer.compute( zeroDispatchKernel.kernel, [ SLOT_LISTS_HEADER ] );

		listSlotsKernel.rayDataStorage = this.rayDataStorage;
		listSlotsKernel.slotLists = this.slotLists;
		listSlotsKernel.rayCount = active;
		this.renderer.compute( listSlotsKernel.kernel, listSlotsKernel.getDispatchSize( active, 1, 1 ) );

	}

	// The slot count the current budget asks for, capped by the pool limit and the pixels left to sample, since each
	// pixel has one path in flight. That's rounded up to a power of two so the pool isn't reallocated at every
	// measurement
	_getRequestedSlotCount( unfinishedPixels ) {

		const budgetSlots = Math.max( 1, Math.floor( this.frameBudget ) );
		const pixelSlots = 2 ** Math.ceil( Math.log2( Math.max( unfinishedPixels, 1 ) ) );
		return Math.min( this.maxRayCount, budgetSlots, pixelSlots );

	}

	// a preview runs at least this many iterations so its samples finish within the frame
	_getPreviewIterations() {

		return Math.max( 1, Math.min( this.context.maxBounces.value, LOW_RES_ITERATIONS ) );

	}

	// a preview steps every path several times, so it covers that many fewer pixels than the budget
	getPreviewPixelBudget() {

		return Math.min( this.frameBudget / this._getPreviewIterations(), this.maxRayCount );

	}

	// Resizes the pool when the budget or the pixels left to sample change it. Paths in flight past a smaller pool
	// are dropped. Returns whether it was resized.
	_applyBudget( pixelCount, unfinishedPixels ) {

		const requested = this._getRequestedSlotCount( unfinishedPixels );
		if ( requested === this.rayCount ) {

			return false;

		}

		this._resizePool( requested, pixelCount );
		return true;

	}

	*createRenderTask() {

		const {
			logicKernel,
			lightCacheKernel,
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
		this.renderer.compute( zeroDispatchKernel.kernel, [ PIXEL_QUEUE_HEADER ] );

		// empty the trace queues of the last task's rays
		zeroDispatchKernel.target = this.rayQueue;
		this.renderer.compute( zeroDispatchKernel.kernel, [ RAY_QUEUE_HEADER ] );

		zeroDispatchKernel.target = this.shadowRayQueue;
		this.renderer.compute( zeroDispatchKernel.kernel, [ RAY_QUEUE_HEADER ] );

		// empty the slot lists
		zeroDispatchKernel.target = this.slotLists;
		this.renderer.compute( zeroDispatchKernel.kernel, [ SLOT_LISTS_HEADER ] );

		// the sample count indexes each pixel's sequence, and the global seed gives each render its own without "stableNoise"
		this.globalSeed = this.stableNoise ? 0 : this.globalSeed + 1;
		logicKernel.globalSeed = this.globalSeed;
		materialKernel.globalSeed = this.globalSeed;
		cameraRayKernel.globalSeed = this.globalSeed;
		subsurfaceKernel.globalSeed = this.globalSeed;
		lightCacheKernel.globalSeed = this.globalSeed;

		// only sort with material graphs, with a key per graph plus one for none. Changing the graphs replaces this task
		const { shadingModel, lightCache, maxSamples } = this.context;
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
		let usedPixelQueue = false;

		// whether the first pass started a path at every pixel, and none have been dropped since
		let startedEveryPixel = false;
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

				// with a slot for every pixel, each keeps sampling the pixel at its index. The queue only spreads the pixels
				// over fewer slots, and rebuilding it takes a full resolution pass
				const slotPerPixel = this.rayCount >= pixelCount;
				if ( slotPerPixel && usedPixelQueue ) {

					// drop the pixels left in the queue, which could be active by the time a smaller pool uses it again
					zeroDispatchKernel.target = this.pixelQueue;
					this.renderer.compute( zeroDispatchKernel.kernel, [ PIXEL_QUEUE_HEADER ] );
					usedPixelQueue = false;

				}

				// rebuild the pixel queue once the slots have popped all of it
				if ( ! firstPass && ! slotPerPixel ) {

					usedPixelQueue = true;

					pixelQueueRebuildDispatchKernel.targetDimensions.copy( targetDimensions );
					this.renderer.compute( pixelQueueRebuildDispatchKernel.kernel, [ 1, 1, 1 ] );

					rebuildPixelQueueKernel.pixelQueue = this.pixelQueue;
					rebuildPixelQueueKernel.sampleCountTarget = this.sampleCountTarget;
					rebuildPixelQueueKernel.targetDimensions.copy( targetDimensions );
					this.renderer.compute( rebuildPixelQueueKernel.kernel, pixelQueueRebuildDispatchKernel.outputDispatch );

				}

				// with one sample per pixel, the first pass can start every path there is
				const hasPathsToStart = maxSamples.value !== 1 || ! startedEveryPixel;
				if ( hasPathsToStart ) {

					// spawn camera rays for the freed slots, find the volumes they start inside of and queue them
					cameraRayKernel.rayDataStorage = this.rayDataStorage;
					cameraRayKernel.pixelQueue = this.pixelQueue;
					cameraRayKernel.rayQueue = this.rayQueue;
					cameraRayKernel.slotLists = this.slotLists;
					cameraRayKernel.sampleCountTarget = this.sampleCountTarget;
					cameraRayKernel.rayCount = spawnCount;
					cameraRayKernel.firstPass = Number( firstPass );
					cameraRayKernel.slotPerPixel = Number( slotPerPixel );
					cameraRayKernel.targetDimensions.copy( targetDimensions );
					this.renderer.compute( cameraRayKernel.kernel, cameraRayKernel.getDispatchSize( spawnCount, 1, 1 ) );

				}

				if ( firstPass ) {

					startedEveryPixel = slotPerPixel;
					firstPass = false;

				}

				// Step 1: convert the queue lengths into indirect dispatch sizes and trace
				rayDispatchConverter.queue = this.rayQueue;
				this.renderer.compute( rayDispatchConverter.kernel, [ 1, 1, 1 ] );

				// resized here, since MaterialKernel still reads the last results after the pool is resized
				this._updateTraceResults();

				traceRayKernel.rayQueue = this.rayQueue;
				traceRayKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
				this.renderer.compute( traceRayKernel.kernel, rayDispatchConverter.outputDispatch );

				shadowDispatchConverter.queue = this.shadowRayQueue;
				this.renderer.compute( shadowDispatchConverter.kernel, [ 1, 1, 1 ] );

				traceShadowRayKernel.shadowRayQueue = this.shadowRayQueue;
				traceShadowRayKernel.rayDataStorage = this.rayDataStorage;
				this.renderer.compute( traceShadowRayKernel.kernel, shadowDispatchConverter.outputDispatch );

				// Step 2: walk the paths inside media for a capped number of steps
				// only subsurface volumes start walks
				if ( walksMedia ) {

					queueMediumWalksKernel.rayDataStorage = this.rayDataStorage;
					queueMediumWalksKernel.mediumQueue = this.mediumQueue;
					queueMediumWalksKernel.slotLists = this.slotLists;

					shadeDispatchConverter.queue = this.slotLists;
					this.renderer.compute( shadeDispatchConverter.kernel, [ 1, 1, 1 ] );
					this.renderer.compute( queueMediumWalksKernel.kernel, shadeDispatchConverter.outputDispatch );

					mediumDispatchConverter.queue = this.mediumQueue;
					this.renderer.compute( mediumDispatchConverter.kernel, [ 1, 1, 1 ] );

					subsurfaceKernel.rayDataStorage = this.rayDataStorage;
					subsurfaceKernel.mediumQueue = this.mediumQueue;
					subsurfaceKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
					subsurfaceKernel.rayCount = spawnCount;
					subsurfaceKernel.stepsPerPass = this.mediumStepsPerPass;
					this.renderer.compute( subsurfaceKernel.kernel, mediumDispatchConverter.outputDispatch );

				}

				logicKernel.outputTarget = this.outputTarget;
				logicKernel.sampleCountTarget = this.sampleCountTarget;
				logicKernel.auxTarget = this.auxTarget ?? this._auxPlaceholder;
				logicKernel.accumulateAux = this.auxTarget ? 1 : 0;
				logicKernel.lowResMode = this.lowResMode ? 1 : 0;

				// Step 3: resolve the trace results — accumulate emission / env, terminate
				// finished paths into the output, and pick the next NEE light for each live path
				logicKernel.rayDataStorage = this.rayDataStorage;
				logicKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
				logicKernel.slotLists = this.slotLists;

				// runs over the traced list and fills the shade list
				beginPassKernel.slotLists = this.slotLists;
				this.renderer.compute( beginPassKernel.kernel, [ 1, 1, 1 ] );
				this.renderer.compute( logicKernel.kernel, beginPassKernel.outputDispatch );

				// read the light cached at the new hits, and store what the finished paths found
				if ( lightCache ) {

					this._updateLightCacheRecords();
					lightCacheKernel.slotLists = this.slotLists;
					lightCacheKernel.rayDataStorage = this.rayDataStorage;
					lightCacheKernel.rayIntersectionsStorage = this.rayIntersectionsStorage;
					lightCacheKernel.records = this.lightCacheRecords;
					this.renderer.compute( lightCacheKernel.kernel, beginPassKernel.outputDispatch );
					lightCache.update( this.renderer );

				}

				// the queues are consumed, so only the slot state and the trace results have to survive a resize
				if ( this._applyBudget( pixelCount, unfinishedPixels ) ) {

					startedEveryPixel = false;

				}

				const {
					rayDataStorage,
					rayIntersectionsStorage,
					rayQueue,
					shadowRayQueue,
					slotLists,
					materialSortOffsets,
					mediumQueue,
				} = this;

				// Step 4: reset the trace queues for the next pass's population, only their lengths need zeroing
				zeroDispatchKernel.target = rayQueue;
				this.renderer.compute( zeroDispatchKernel.kernel, [ RAY_QUEUE_HEADER ] );

				zeroDispatchKernel.target = shadowRayQueue;
				this.renderer.compute( zeroDispatchKernel.kernel, [ RAY_QUEUE_HEADER ] );

				if ( walksMedia ) {

					zeroDispatchKernel.target = mediumQueue;
					this.renderer.compute( zeroDispatchKernel.kernel, [ MEDIUM_QUEUE_HEADER ] );

				}

				// the material sort and MaterialKernel run over the shade list
				shadeDispatchConverter.queue = slotLists;
				this.renderer.compute( shadeDispatchConverter.kernel, [ 1, 1, 1 ] );
				const shadeDispatch = shadeDispatchConverter.outputDispatch;

				// sort the slots by material graph for MaterialKernel
				if ( sortByMaterial ) {

					zeroDispatchKernel.target = materialSortOffsets;
					this.renderer.compute( zeroDispatchKernel.kernel, [ sortKeyCount ] );

					countSortKeysKernel.rayDataStorage = rayDataStorage;
					countSortKeysKernel.rayIntersectionsStorage = rayIntersectionsStorage;
					countSortKeysKernel.materialSortOffsets = materialSortOffsets;
					countSortKeysKernel.slotLists = slotLists;
					this.renderer.compute( countSortKeysKernel.kernel, shadeDispatch );

					sortKeyOffsetsKernel.materialSortOffsets = materialSortOffsets;
					sortKeyOffsetsKernel.keyCount = sortKeyCount;
					this.renderer.compute( sortKeyOffsetsKernel.kernel, [ 1, 1, 1 ] );

					writeSortedIndicesKernel.rayDataStorage = rayDataStorage;
					writeSortedIndicesKernel.rayIntersectionsStorage = rayIntersectionsStorage;
					writeSortedIndicesKernel.materialSortOffsets = materialSortOffsets;
					writeSortedIndicesKernel.slotLists = slotLists;
					this.renderer.compute( writeSortedIndicesKernel.kernel, shadeDispatch );

				}

				// Step 5: evaluate materials — sample the bsdf, and enqueue the bounce + shadow rays for the next pass, which
				// may be in the next update
				materialKernel.rayDataStorage = rayDataStorage;
				materialKernel.rayIntersectionsStorage = rayIntersectionsStorage;
				materialKernel.rayQueue = rayQueue;
				materialKernel.shadowRayQueue = shadowRayQueue;
				materialKernel.slotLists = slotLists;
				this.renderer.compute( materialKernel.kernel, shadeDispatch );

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
