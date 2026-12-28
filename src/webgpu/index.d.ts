import { Camera, Color, EventDispatcher, Object3D, RenderTarget, Scene, Texture, ExternalTexture } from 'three';
import { StorageArrayTexture, WebGPURenderer, MeshBasicNodeMaterial, MeshBasicNodeMaterialParameters } from 'three/webgpu';
import { BVHWorker } from '../index.js';

// three.js type augmentation

declare module 'three' {

	export interface Material {

		matte?: boolean;

	}

	// scattering in volumes and through thin walled surfaces from "KHR_materials_scatter", and the texture of
	// "KHR_materials_retroreflection"
	export interface MeshPhysicalMaterial {

		retroreflectivityMap?: Texture | null;
		scatterStrength?: number;
		scatterStrengthMap?: Texture | null;
		multiscatterColor?: Color;
		multiscatterColorMap?: Texture | null;
		scatterAnisotropy?: number;

	}

	export interface Object3D {

		visibleToShadowRays?: boolean;
		visibleToCameraRays?: boolean;

	}

	export interface Light {

		visibleToCameraRays?: boolean;

	}

	export interface SpotLight {

		radius?: number;

	}

	export interface DirectionalLight {

		radius?: number;

	}

	export interface RectAreaLight {

		isCircular?: boolean;

	}

}

// constants

export type RandomStrategy = object;

export const RANDOM_PCG: RandomStrategy;
export const RANDOM_SOBOL: RandomStrategy;
export const RANDOM_BLUE_DITHER: RandomStrategy;

export const TRANSMISSIVE_BACKGROUND_ENVIRONMENT: 0;
export const TRANSMISSIVE_BACKGROUND_OVERLAY: 1;
export const TRANSMISSIVE_BACKGROUND_TRANSPARENT: 2;

export type TransmissiveBackgroundMode =
	typeof TRANSMISSIVE_BACKGROUND_ENVIRONMENT |
	typeof TRANSMISSIVE_BACKGROUND_OVERLAY |
	typeof TRANSMISSIVE_BACKGROUND_TRANSPARENT;

// environment

export class BlurredEnvMapGenerator {

	constructor( renderer: WebGPURenderer );

	generate( texture: Texture, blur?: number, width?: number | null, height?: number | null ): Promise<Texture>;
	dispose(): void;

}

// materials

export class FogVolumeNodeMaterial extends MeshBasicNodeMaterial {

	constructor( parameters?: MeshBasicNodeMaterialParameters & { density?: number, scatterAnisotropy?: number } );

	readonly isFogVolumeMaterial: true;
	density: number;
	scatterAnisotropy: number;

}

// upscaler

export interface FSRUpscalerOptions {

	Upscaler: Function;
	sharpness?: number;

}

export class FSRUpscaler {

	constructor( options: FSRUpscalerOptions );

	Upscaler: Function;
	sharpness: number;

	readonly texture: Texture | null;

	init( renderer: WebGPURenderer ): void;
	upscale( source: Texture, camera: Camera, width: number, height: number ): Texture;
	dispose(): void;

}

// denoiser

export interface OIDNDenoiserOptions {

	loadDenoiser: Function;
	auxWeightsUrl?: string;
	colorWeightsUrl?: string;
	useAuxiliaryBuffers?: boolean;
	fadeDuration?: number;

}

export interface OIDNDenoiserEventMap {

	'error': { error: Error };
	'progress': { progress: number };

}

export class OIDNDenoiser extends EventDispatcher<OIDNDenoiserEventMap> {

	constructor( options: OIDNDenoiserOptions );

	loadDenoiser: Function;
	auxWeightsUrl: string;
	colorWeightsUrl: string | undefined;
	useAuxiliaryBuffers: boolean;
	fadeDuration: number;

	readonly texture: ExternalTexture | null;
	readonly complete: boolean;
	readonly running: boolean;

	init( renderer: WebGPURenderer ): void;
	update( target: Texture, aux?: StorageArrayTexture | null ): Texture | null;
	denoise( color: Texture, albedo?: Texture | null, normal?: Texture | null ): Promise<void>;
	reset(): void;
	dispose(): void;

}

// light caches

export class LightCache {

	reset( renderer: WebGPURenderer, sceneChanged: boolean ): void;
	update( renderer: WebGPURenderer ): void;
	dispose(): void;

}

// baking

declare class MapBaker extends WebGPUPathTracer {

	channel: number;
	readonly texture: Texture;

	setScene( scene: Scene, root: Object3D ): Promise<void>;

}

export class LightmapBaker extends MapBaker {}

export class AOMapBaker extends MapBaker {

	radius: number;
	falloff: boolean;

}

export class VertexLightBaker extends WebGPUPathTracer {

	setScene( scene: Scene, root: Object3D ): Promise<void>;

}

// path tracer

export interface SampleCounts {

	min: number;
	max: number;
	avg: number;
	finished: number;
	samplesPerSecond: number;
	renderTime: number;
	elapsedTime: number;

}

export interface AtlasTexture {

	readonly texture: Texture;
	readonly width: number;
	readonly height: number;
	readonly pageCount: number;

}

export interface ColorSpaceAtlasTexture {

	readonly linearAtlas: AtlasTexture;
	readonly srgbAtlas: AtlasTexture;
	readonly pageCount: number;

}

export interface DebugBoundsOptions {

	displayTLAS?: boolean;
	displayBLAS?: boolean;
	stopAtSurface?: boolean;
	saturationCount?: number;

}

export interface WebGPUPathTracerEventMap {

	'complete': {};
	'progress': { stage: 'building' | 'compiling' | 'rendering' | 'denoising', progress: number | null, samples?: SampleCounts };

}

export class WebGPUPathTracer extends EventDispatcher<WebGPUPathTracerEventMap> {

	constructor( renderer: WebGPURenderer );

	maxBounces: number;
	frameBudget: number;
	adaptiveFrameBudget: boolean;
	targetFrameTime: number;
	maxTransparentBounces: number;
	maxDiffuseBounces: number;
	maxGlossyBounces: number;
	maxTransmissiveBounces: number;
	maxSubsurfaceBounces: number;
	maxFogBounces: number;
	maxSamples: number;
	transmissiveBackground: TransmissiveBackgroundMode;
	filterGlossyFactor: number;
	multipleImportanceSampling: boolean;
	clampDirect: number;
	clampIndirect: number;

	minSamples: number;
	renderDelay: number;
	fadeDuration: number;
	dynamicLowRes: boolean;
	renderScale: number;
	interpolateDisplay: boolean;
	synchronizeRenderSize: boolean;
	renderToCanvas: boolean;
	generateMissingAttributes: boolean;
	commonAttributes: Array<string>;
	stableNoise: boolean;
	pause: boolean;

	readonly renderer: WebGPURenderer;
	readonly frameTime: number;
	readonly complete: boolean;
	readonly fadeState: number;
	readonly lowResTarget: Texture;
	readonly lowResMode: boolean;
	readonly compiling: boolean;
	readonly textureAtlas: ColorSpaceAtlasTexture;

	getSampleCountsAsync(): Promise<SampleCounts>;
	setMultipleImportanceSampling( value: boolean ): void;
	setDenoiser( denoiser: OIDNDenoiser | null ): void;
	setUpscaler( upscaler: FSRUpscaler | null ): void;
	setLightCache( lightCache: LightCache | null ): void;

	setScene( scene: Scene, camera: Camera ): Promise<void>;
	setBVHWorker( WorkerConstructor: ( new () => BVHWorker & { dispose(): void } ) | null ): void;
	setRandom( random: RandomStrategy ): void;
	setCamera( camera: Camera ): void;
	setSize( x: number, y: number ): void;

	updateMaterials(): void;
	updateTransforms(): void;
	updateCamera(): void;
	updateEnvironment(): void;
	updateLights(): void;

	reset( sceneChanged?: boolean ): void;
	renderSample(): void;
	renderTo( target?: RenderTarget | null, options?: { output?: 'beauty' | 'accumulated', resize?: boolean } ): void;
	renderDebugBounds( options?: DebugBoundsOptions ): void;
	renderTextureAtlas( layer?: number ): void;
	renderSampleDensity(): void;
	renderAuxBuffer( buffer?: 'albedo' | 'normal' ): void;
	getRenderTime(): number;
	dispose(): void;

}
