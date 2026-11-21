import { Vector2 } from 'three/webgpu';
import { PathTracerMegaKernel } from './compute/PathTracerMegaKernel.js';
import { FILTER_GLOSSY_DISABLED } from './nodes/material.wgsl.js';
import { PathTracerBackend } from './PathTracerBackend.js';
import { getAdaptiveSettings } from './nodes/adaptive.wgsl.js';

const _size = new Vector2();

export class MegaKernelPathTracer extends PathTracerBackend {

	constructor( renderer ) {

		super( renderer );

		// kernels
		this.kernel = new PathTracerMegaKernel( ).setWorkgroupSize( 8, 8, 1 );
		this.kernel.context.clampDirect = this.clampDirect;
		this.kernel.context.clampIndirect = this.clampIndirect;

	}

	setBVHData( bvhData ) {

		this.kernel.context.bvhData = bvhData;
		this.rebuild();

	}

	rebuild() {

		super.rebuild();
		this.kernel.needsUpdate = true;
		this.reset();

	}

	setRandom( random ) {

		this.kernel.context.random = random;
		this.rebuild();

	}

	setShadingModel( shadingModel ) {

		this.kernel.context.shadingModel = shadingModel;
		this.rebuild();

	}

	setCameraUniforms( cameraUniforms ) {

		this.kernel.context.camera = cameraUniforms;
		this.rebuild();

	}

	setFilterGlossy( value ) {

		// the kernel takes the inverted threshold, mirroring Cycles
		this.kernel.filterGlossy = value === 0 ? FILTER_GLOSSY_DISABLED : 1 / value;
		this.reset();

	}

	setLightsInfo( lightsInfo ) {

		this.kernel.lightsInfo = lightsInfo;
		this.kernel.envInfo = lightsInfo.envInfo;
		this.rebuild();

	}

	setMultipleImportanceSampling( enabled ) {

		this.kernel.misEnabled = enabled ? 1 : 0;
		this.reset();

	}

	setBackgroundInfo( backgroundInfo ) {

		this.kernel.backgroundInfo = backgroundInfo;
		this.rebuild();

	}

	setTransmissiveBackground( value ) {

		this.kernel.transmissiveBackground = value;
		this.reset();

	}

	compileKernels() {

		super.compileKernels( [ this.kernel ] );

	}

	*createRenderTask() {

		const {
			kernel,
			maxBounces,
			maxTransparentBounces,
			maxDiffuseBounces,
			maxGlossyBounces,
			maxTransmissiveBounces,
			maxSubsurfaceBounces,
			maxFogBounces,
			cameraInVolume,

			outputTarget,
			sampleCountTarget,
			lowResMode,
		} = this;

		const tiles = new Vector2();

		// init parameters
		kernel.outputTarget = outputTarget;
		kernel.sampleCountTarget = sampleCountTarget;

		kernel.maxBounces = maxBounces;
		kernel.maxTransparentBounces = maxTransparentBounces;
		kernel.maxDiffuseBounces = maxDiffuseBounces;
		kernel.maxGlossyBounces = maxGlossyBounces;
		kernel.maxTransmissiveBounces = maxTransmissiveBounces;
		kernel.maxSubsurfaceBounces = maxSubsurfaceBounces;
		kernel.maxFogBounces = maxFogBounces;
		kernel.cameraInVolume = Number( cameraInVolume );

		// each render gets its own seed without "stableNoise"
		kernel.globalSeed = this.stableNoise ? 0 : kernel.globalSeed + 1;

		// Number of tile cycles that have finished, ie. the sample count every pixel has reached without adaptive sampling
		let completedSamples = 0;

		// the dispatches of the current update and the pixels they cover
		let updateDispatches = 0;
		let updateWork = 0;

		while ( true ) {

			kernel.maxSamples = this.maxSamples;
			kernel.auxTarget = this.auxTarget ?? this._auxPlaceholder;
			kernel.accumulateAux = this.auxTarget ? 1 : 0;

			const adaptive = getAdaptiveSettings( this.adaptiveThreshold, this.adaptiveMinSamples );
			kernel.adaptiveThreshold = adaptive.threshold;
			kernel.adaptiveMinSamples = adaptive.minSamples;

			// skip the tile loop entirely once every pixel is finished. With adaptive sampling a pixel stopped by its
			// neighbors can resume past this, so the cycles go on until the measured counts end the render
			if ( this.adaptiveThreshold === 0 && this.maxSamples !== 0 && completedSamples >= this.maxSamples ) {

				yield updateWork;
				updateDispatches = 0;
				updateWork = 0;
				continue;

			}

			// split the frame into near square tiles no larger than the budget, or one tile when the frame fits in it
			this.getSize( _size );
			const tileSide = Math.sqrt( this.frameBudget );
			const fitsBudget = lowResMode || _size.x * _size.y <= this.frameBudget;
			tiles.x = fitsBudget ? 1 : Math.ceil( _size.x / tileSide );
			tiles.y = fitsBudget ? 1 : Math.ceil( _size.y / tileSide );

			// the rounded up tile size can cover the frame in fewer tiles
			const tileSize = kernel.tileSize;
			this.getSize( tileSize ).divide( tiles ).ceil();
			tiles.x = Math.ceil( _size.x / tileSize.x );
			tiles.y = Math.ceil( _size.y / tileSize.y );

			const tileCount = tiles.x * tiles.y;

			const dispatchSize = kernel.getDispatchSize( tileSize.x, tileSize.y );

			// a frame rendered in one tile takes as many samples per update as fit in the budget
			let updateSamples = 1;
			if ( tileCount === 1 && ! lowResMode ) {

				updateSamples = Math.max( 1, Math.floor( this.frameBudget / ( _size.x * _size.y ) ) );

			}

			for ( let x = 0; x < tiles.x; x ++ ) {

				for ( let y = 0; y < tiles.y; y ++ ) {

					kernel.offset.set( x, y ).multiply( tileSize );
					this.dispatch( kernel, dispatchSize );

					// the pixels the tile covers within the frame
					const tileWidth = Math.min( tileSize.x, _size.x - kernel.offset.x );
					const tileHeight = Math.min( tileSize.y, _size.y - kernel.offset.y );
					updateWork += tileWidth * tileHeight;

					updateDispatches ++;
					if ( updateDispatches >= updateSamples ) {

						yield updateWork;
						updateDispatches = 0;
						updateWork = 0;

					}

				}

			}

			completedSamples ++;

		}

	}

	dispose() {

		super.dispose();

		// TODO: dispose of all buffers
		this.kernel.dispose();

	}

}
