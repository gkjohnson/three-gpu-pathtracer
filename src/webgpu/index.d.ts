import { Camera, Color, DirectionalLight, EventDispatcher, Mesh, Object3D, RenderTarget, Scene, Texture, ExternalTexture, Vector2 } from 'three';
import { StorageArrayTexture, StorageBufferAttribute, WebGPURenderer, MeshBasicNodeMaterial, MeshBasicNodeMaterialParameters } from 'three/webgpu';
import { ObjectInfo } from 'three-mesh-bvh/webgpu';
import { BVHWorker } from '../index.js';

// three.js type augmentation

declare module 'three' {

	export interface Material {

		matte?: boolean;

	}

	// scattering in volumes and through thin walled surfaces from "KHR_materials_scatter"
	export interface MeshPhysicalMaterial {

		scatterStrength?: number;
		scatterStrengthMap?: Texture | null;
		multiscatterColor?: Color;
		multiscatterColorMap?: Texture | null;
		scatterAnisotropy?: number;

	}

	export interface Object3D {

		visibleToShadowRays?: boolean;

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
	auxWeightsUrl: string;
	colorWeightsUrl?: string;
	useAuxiliaryBuffers?: boolean;
	onBeforeDenoise?: OIDNBeforeDenoiseCallback | null;

}

export interface OIDNDenoiseImages {

	color?: Texture;
	albedo?: Texture | null;
	normal?: Texture | null;

}

export type OIDNBeforeDenoiseCallback = ( color: Texture, albedo: Texture | null, normal: Texture | null ) => OIDNDenoiseImages;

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
	onBeforeDenoise: OIDNBeforeDenoiseCallback | null;

	readonly texture: ExternalTexture | null;
	readonly complete: boolean;
	readonly running: boolean;

	init( renderer: WebGPURenderer ): void;
	update( target: Texture, aux?: StorageArrayTexture | null ): Texture | null;
	denoise( color: Texture, albedo?: Texture | null, normal?: Texture | null ): Promise<void>;
	reset(): void;
	dispose(): void;

}

// shading model

export class ShadingModel {

	structs: object;
	storage: object;
	fns: object;
	textures: Array<Texture>;

	init( renderer: WebGPURenderer ): void;
	updateFunctions(): void;
	getTextureDescriptor( material: object, key: string ): number;
	getField( material: object, key: string, def: any ): any;
	writeTextureMatrixToArray( material: object, textureKey: string, array: Float32Array, offset: number ): number;
	writeMaterialsBuffer( materials: Array<object> ): { materialData: Int32Array };
	dispose(): void;

}

export class GLTFShadingModel extends ShadingModel {

	constructor( options?: object );

}

// baking

export interface AOMapShadingModelOptions {

	radius?: number;
	falloff?: boolean;

}

export class AOMapShadingModel extends ShadingModel {

	constructor( options?: AOMapShadingModelOptions );

	radius: { value: number };
	falloff: { value: number };

}

export class LightmapShadingModel extends GLTFShadingModel {}

export class UVMapCamera extends Camera {

	constructor( root: Object3D );

	root: Object3D;
	readonly idTexture: { readonly texture: Texture };

	dispose(): void;

}

export class AOMapCamera extends UVMapCamera {}

export interface LightmapCameraOptions {

	originOffset?: number;

}

export class LightmapCamera extends UVMapCamera {

	constructor( root: Object3D, options?: LightmapCameraOptions );

	originOffset: { value: number };

}

export interface VertexLightmapCameraOptions {

	originOffset?: number;
	filter?: ( mesh: Mesh ) => boolean;
	isTwoSided?: ( mesh: Mesh ) => boolean;

}

export class VertexLightmapCamera extends Camera {

	constructor( root: Object3D, options?: VertexLightmapCameraOptions );

	root: Object3D;
	originOffset: { value: number };
	readonly vertexCount: number;
	readonly light: StorageBufferAttribute;

	getSize( target: Vector2 ): Vector2;
	updateVertices(): void;
	forEachMesh( callback: ( mesh: Mesh ) => void ): void;
	updateLight( pathTracer: WebGPUPathTracer ): void;
	copyToAttributes( pathTracer: WebGPUPathTracer, mesh: Mesh, front: StorageBufferAttribute, back?: StorageBufferAttribute | null ): void;
	dispose(): void;

}

export class VertexLightmapShadingModel extends LightmapShadingModel {

	constructor( camera: VertexLightmapCamera, liveLights?: Array<DirectionalLight> );

}

export interface VertexLightmapBakerOptions {

	attributeName?: string;
	samples?: number;
	liveLights?: Array<DirectionalLight>;

}

export interface VertexLightmapBakerEventMap {

	'update': { camera: VertexLightmapCamera };

}

export class VertexLightmapBaker extends EventDispatcher<VertexLightmapBakerEventMap> {

	constructor( renderer: WebGPURenderer, options?: VertexLightmapBakerOptions );

	attributeName: string;
	liveLights: Array<DirectionalLight>;
	readonly pathTracer: WebGPUPathTracer;
	readonly complete: boolean;

	setScene( scene: Scene ): Promise<void>;
	update(): void;
	dispose(): void;

}

export interface VertexLightSmootherOptions {

	iterations?: number;

}

export class VertexLightSmoother {

	constructor( renderer: WebGPURenderer, options?: VertexLightSmootherOptions );

	iterations: number;

	smooth( camera: VertexLightmapCamera ): void;
	dispose(): void;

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

	readonly frameTime: number;
	readonly complete: boolean;
	readonly fadeState: number;
	readonly lowResTarget: Texture;
	readonly lowResMode: boolean;
	readonly compiling: boolean;
	readonly textureAtlas: AtlasTexture;

	getSampleCountsAsync(): Promise<SampleCounts>;
	setShadingModel( shadingModel: ShadingModel ): void;
	getObjectInfo( object: Mesh, instanceId?: number, group?: number ): ObjectInfo | null;
	setMultipleImportanceSampling( value: boolean ): void;
	setDenoiser( denoiser: OIDNDenoiser | null ): void;
	setUpscaler( upscaler: FSRUpscaler | null ): void;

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

	reset(): void;
	renderSample(): void;
	renderTo( target?: RenderTarget | null, options?: { output?: 'beauty' | 'accumulated', resize?: boolean } ): void;
	renderDebugBounds( options?: DebugBoundsOptions ): void;
	renderTextureAtlas( layer?: number ): void;
	renderSampleDensity(): void;
	renderAuxBuffer( buffer?: 'albedo' | 'normal' ): void;
	getRenderTime(): number;
	dispose(): void;

}
