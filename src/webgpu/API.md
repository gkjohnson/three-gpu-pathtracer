<!-- This file is generated automatically. Do not edit it directly. -->
# three-gpu-pathtracer/webgpu

## Constants

### _colorVec

```js
_colorVec
```

## Random Strategies

### RANDOM_PCG

```js
RANDOM_PCG: Object
```

Uncorrelated pseudo random samples. Converges slowest but never shows structured artifacts.

### RANDOM_SOBOL

```js
RANDOM_SOBOL: Object
```

Sobol low discrepancy samples, scrambled per pixel. Converges faster than `RANDOM_PCG`. The default.

### RANDOM_BLUE_DITHER

```js
RANDOM_BLUE_DITHER: Object
```

The same Sobol sequence for every pixel, offset by a blue noise dither so early frames read as
smooth grain rather than clumped noise.

## Transmissive Background Modes

### TRANSMISSIVE_BACKGROUND_ENVIRONMENT

```js
TRANSMISSIVE_BACKGROUND_ENVIRONMENT: number
```

Sample the environment map, so glass shows what is behind it.

### TRANSMISSIVE_BACKGROUND_OVERLAY

```js
TRANSMISSIVE_BACKGROUND_OVERLAY: number
```

Set the opacity from the transmitted light intensity, tinted by the environment lighting.

### TRANSMISSIVE_BACKGROUND_TRANSPARENT

```js
TRANSMISSIVE_BACKGROUND_TRANSPARENT: number
```

Attenuate the background by the transmitted light, so glass renders against transparency.

## BlurredEnvMapGenerator

Produces a PMREM prefiltered, optionally downsampled equirectangular copy of an environment
map. Blurring removes the small bright details that make an environment slow to converge.


### .constructor

```js
constructor( renderer: WebGPURenderer )
```

### .dispose

```js
dispose(): void
```

Frees every GPU resource held by the generator.


### .generate

```js
async generate(
	texture: Texture,
	blur = 0: number,
	width = null: number,
	height = null: number
): Promise<Texture>
```

Renders a blurred copy of the given environment map. The source texture is left untouched.

> [!NOTE]
> The returned texture is owned by the caller and must be disposed.

## FSRUpscaler

Upscales a path traced image with FSR, to the drawing buffer size when presented. Pass one to
"WebGPUPathTracer.setUpscaler".

The "Upscaler" class is passed in rather than imported so it does not become a dependency.

```js
import { Upscaler } from '@pmndrs/upscaler';
pathTracer.setUpscaler( new FSRUpscaler( { Upscaler } ) );
```


### .texture

```js
texture: Texture | null
```

The last upscaled result, or null until the first upscale.


### .constructor

```js
constructor(
	{
		// The `Upscaler` class from `@pmndrs/upscaler`.
		Upscaler: function,
		sharpness?: number,
	}
)
```

Every field below can also be assigned after construction.

### .init

```js
init( renderer: WebGPURenderer ): void
```


### .upscale

```js
upscale(
	source: Texture,
	camera: Camera,
	width: number,
	height: number
): Texture
```

Upscales a texture to the given size.


## MaterialGraphs

Builds node materials' TSL graphs into the surface record, as "ShadingModel.materialGraphs".


### .descriptorUniforms

```js
descriptorUniforms: Map<Texture, UniformNode>
```


### .update

```js
update(
	materials: Array<Material>,
	outputs: Array<{property:string, field:string, type:string, transform: (function()|undefined), write: (string|undefined)}>
): boolean
```

Collects the materials' graphs for the shading model's outputs. Returns true if the kernels need rebuilding.


### .getGraphIndex

```js
getGraphIndex( material: Material ): number
```

Returns the material's "graphIndex", or -1 without graphs.


### .getDescriptorUniform

```js
getDescriptorUniform( texture: Texture ): UniformNode
```

Returns the uniform holding a graph texture's atlas descriptor, adding the texture the first time the graphs
sample it.


## OIDNDenoiser

Runs Open Image Denoise over a path traced image. Pass one to
"WebGPUPathTracer.setDenoiser", or drive it directly with "denoise".

"initUNetFromURL" and the weights are passed in rather than imported so neither the library
nor the network files become a dependency.

```js
import { initUNetFromURL } from 'oidn-webgpu';
pathTracer.setDenoiser( new OIDNDenoiser( { initUNetFromURL, auxWeightsUrl } ) );
```

Weights come from the oidn-weights repository, where the "_small" and "_large" variants trade
quality against download size and per tile cost.


### events

```js
// Fired when a pass started by `update` fails, such as the weights failing to download, with the
// failure as the event's `error`. No other pass starts until a reset.
{ type: 'error' }

// Fired as each tile of a pass finishes, with the fraction of the pass done as `progress`.
{ type: 'progress' }
```

### .texture

```js
texture: ExternalTexture | null
```

The denoised result, or null until the first tile has been produced.


### .complete

```js
complete: boolean
```

Whether a pass has finished. Stays true until reset.


### .running

```js
running: boolean
```

Whether a pass is running. The work is spread over several frames.


### .constructor

```js
constructor(
	{
		initUNetFromURL: function,

		// Weights for the guided model.
		auxWeightsUrl: string,

		// Weights for the color only model, needed only when
		// `useAuxiliaryBuffers` is `false`.
		colorWeightsUrl?: string,
		useAuxiliaryBuffers?: boolean,
		maxTileSize?: number | null,

		// `false` pins every tile to `maxTileSize`. An object tunes
		// the adaptive sizing.
		dynamicTile?: DynamicTileSetting | null,
	}
)
```

Every field below can also be assigned after construction.

### .init

```js
init( renderer: WebGPURenderer ): void
```


### .update

```js
update(
	target: Texture,
	aux = null: StorageArrayTexture | null
): Texture | null
```

Unpacks the auxiliary buffers the path tracer accumulated and starts a pass. Safe to call
every frame.


### .denoise

```js
async denoise(
	color: Texture,
	albedo = null: Texture | null,
	normal = null: Texture | null
): void
```

Runs a pass unless one is already running or finished. The optional albedo and normal
buffers guide the filter and select the guided model. Both hold [0,1] values, with normals
mapped so a flat normal is (0.5, 0.5, 1).


### .reset

```js
reset(): void
```

Drops any running pass and the last result. Call it whenever the image changes, such as when
the camera moves.


## ShadingModel

Defines how the pathtracer interprets the scene's materials. The base model renders each material's color as an
opaque, double sided, diffuse surface. See GLTFShadingModel for the full glTF material.

The ray traversal, medium stack and kernels read the materials only through the "fns" below, so a custom material
struct only needs the fields its functions read.

A custom surface record struct must be named "SurfaceRecord" and keep the fields the kernels read: "normal",
"color", "emission" and "opacity", along with any its functions read.

The kernels read the "structs", "storage" and "fns" members through the node context as "shadingModel".


### .init

```js
init(): void
```

Called once per material
Adds ability to initialize state


### .updateFunctions

```js
updateFunctions(): void
```

Assigns the structs and functions the kernels read. Subclasses call it and then replace the ones
they change:
- "structs.material": the struct each material is written to.
- "structs.surfaceRecord": the struct a surface is evaluated into at a hit.
- "fns.sampleTexel": ( uv, map, lod ) -> vec4f, sampling a material's texture from the atlas.
- "fns.getTextureSize": ( map ) -> vec2f, the size of a material's texture in the atlas.
- "fns.getSurfaceRecord": ( material, objectColor, vertexData, hit, view, blurRoughness ) -> SurfaceRecord,
  reading the surface from the material struct at a HitRecord, tinted by the object's instance color.
- "fns.bsdfSample": ( hit, surface, worldView ) -> ScatterRecord, sampling the next direction.
- "fns.bsdfEvalPdf": ( hit, surface, worldView, worldLight ) -> ScatterRecord, the bsdf value and sampling
  pdf for a given light direction, used by next event estimation.
- "fns.getHitOpacity": ( materialIndex, objectAlpha, indices, attributesOffset, barycoord, side ) -> f32, the
  opacity of a triangle the ray traversal hits, with its vertices read at "attributesOffset": 0 for a face on a
  side the material doesn't render, a side of 0 counting either side, or for a fully transparent or alpha tested
  surface, below 1 for a partially transparent one, and 1 otherwise. Defaults to 1.
- "fns.getHitEmission": ( materialIndex, indices, attributesOffset, barycoord, side ) -> vec3f, the light a point
  on a triangle emits from the side "side", read by the emissive triangle light sampling. Defaults to none.
- "fns.getMaterialMedium": ( materialIndex ) -> MaterialMedium, the material's volume. Defaults to none.
- "fns.applyDispersion": ( ptr<SurfaceRecord>, wavelength ) -> bool, refracting a dispersive surface at a
  wavelength, returning whether the surface is dispersive. Defaults to false.
- "fns.isAuxSurface": ( surface, scatter ) -> bool, whether the denoiser's guides show the surface rather than
  what it reflects or transmits. Defaults to true.
- "fns.isMatte": ( surface ) -> bool, whether the surface renders transparent to the camera. Defaults to false.


### .updateFeatures

```js
updateFeatures(): boolean
```

Detects the optional features the materials use, like "FOG", so the kernels only compile in the code
for those. Called by "updateMaterials". Returns whether the set changed, so the kernels need rebuilding.


### .detectFeatures

```js
detectFeatures(): void
```

Marks the features a material uses with "features.setUsed". The base model supports none.


### .getEmissiveLuminance

```js
getEmissiveLuminance(): number
```

Returns the luminance a material emits per unit area, which the emissive triangle light sampling weighs the
triangles by. It only needs to estimate what "fns.getHitEmission" returns, and anything above zero is sampled.
The base model emits nothing.


### .updateTextures

```js
updateTextures( renderer: WebGPURenderer ): void
```

Packs the materials' textures, and the textures their graphs sampled when the kernels built, into the atlas
"fns.sampleTexel" reads. The atlas only repacks when the set of textures changed. Called by "updateMaterials" and
after the kernels build.


### .getTextureDescriptor

```js
getTextureDescriptor(): void
```

Returns the "*Map" descriptor of a material's texture, or -1 without one, adding the texture to
"textures" by its shareable source. For use in "writeMaterialsBuffer".


### .addTexture

```js
addTexture(): void
```

Adds a texture to "textures" by its shareable source, if it isn't there yet.


### .getAtlasDescriptor

```js
getAtlasDescriptor(): void
```

Returns the descriptor "fns.sampleTexel" samples a texture in "textures" with.


### .isVolumeMaterial

```js
isVolumeMaterial(): void
```

Returns whether the material is a volume the camera can be inside of. Defaults to false.


### .writeTextureMatrixToArray

```js
writeTextureMatrixToArray(): void
```

Writes the uv transform of a material's texture as a padded mat3, returning the floats written. For
use in "writeMaterialsBuffer".


### .writeMaterialsBuffer

```js
writeMaterialsBuffer(): void
```

Must write the given materials to an array in the material struct layout, returning
{ materialData }. The "*Map" fields index the textures added with "getTextureDescriptor"


## WebGPUPathTracer

Progressive path tracer running on WebGPU. Call [WebGPUPathTracer#setScene](WebGPUPathTracer#setScene) once,
then [WebGPUPathTracer#renderSample](WebGPUPathTracer#renderSample) every frame to accumulate samples into the canvas.

The scene is captured when `setScene` is called, so changes to geometry, materials, lights, or
the environment afterward require the matching `update*` function. Any change that invalidates
the accumulated image restarts it.

> [!NOTE]
> Node materials' TSL graphs are path traced, with these limitations:
> - `thicknessNode`, `attenuationDistanceNode`, `attenuationColorNode`, `retroreflectivityNode`, `positionNode`,
>   `vertexNode`, `fragmentNode`, `outputNode`, `maskNode`, `alphaTestNode`, `aoNode`, `lightsNode`, `envNode` and
>   the shadow nodes are ignored.
> - `opacityNode`, the alpha of `colorNode` and `Discard` don't affect shadows, which use the material's own opacity,
>   so lighting through them is incorrect.
> - Emissive graphs aren't sampled as lights, so they converge slower than emissive materials.
> - Transmission graphs don't make a material a volume.
> - Screen space derivatives are zero, so nodes relying on them, like `mx_heighttonormal`, add no relief.
> - Custom attributes, uv channels past `uv1`, per instance data like `instanceIndex`, and vertex stage values aren't
>   available, and custom nodes reading the rendered object while building fail.
> - Texture bias, gradients and explicit levels are ignored. 3D, cube and array textures count against the kernels'
>   texture bindings.
> - Every unique graph is compiled into the kernels, so scenes with many graphs take longer to compile.

### events

```js
// Fired once every pixel has reached `maxSamples` and an attached denoiser has finished. Fires
// again after a reset, or after `maxSamples` is raised, once the render has caught up.
{ type: 'complete' }

// Fired as the render advances. `stage` is "building", "compiling", "rendering" or "denoising", and
// `progress` is the fraction of it done, or null when unknown. "rendering" also gives the sample
// counts as `samples`, reported a few times a second.
{ type: 'progress' }
```

### .maxBounces

```js
maxBounces: number = 15
```

Maximum number of times a ray can scatter before the path is terminated. Higher values
resolve more indirect light at the cost of speed.


### .frameBudget

```js
frameBudget: number = 250000
```

Number of path steps dispatched per [WebGPUPathTracer#renderSample](WebGPUPathTracer#renderSample) call,
independent of resolution. Raising it trades frame rate for convergence speed.


### .frameTime

```js
readonly frameTime: number
```

GPU time in milliseconds of a recent [WebGPUPathTracer#renderSample](WebGPUPathTracer#renderSample) call. Only measured
when the renderer is created with `trackTimestamp: true`.


### .maxTransparentBounces

```js
maxTransparentBounces: number = 15
```

Maximum number of alpha tested surfaces a ray can pass through. Counted separately from
[WebGPUPathTracer#maxBounces](WebGPUPathTracer#maxBounces) so foliage and cutouts cannot exhaust the bounce budget.


### .maxSubsurfaceBounces

```js
maxSubsurfaceBounces: number = 256
```

Maximum number of scatter events a path can take inside a subsurface scattering volume. Counted
separately from [WebGPUPathTracer#maxBounces](WebGPUPathTracer#maxBounces). Paths that reach it end, darkening dense volumes.


### .maxFogBounces

```js
maxFogBounces: number = 0
```

Maximum number of times a path continues after scattering in fog. Light is still sampled at the
scatter that reaches it, so 0 renders single scattering, as Cycles' volume bounces do. Fog scatters
also count toward [WebGPUPathTracer#maxBounces](WebGPUPathTracer#maxBounces).


### .maxSamples

```js
maxSamples: number = 0
```

Stops accumulating once every pixel reaches this many samples. A denoiser only runs once the
render has stopped, so it has no effect while this is `0`.

> [!NOTE]
> `0` renders indefinitely.

### .complete

```js
complete: boolean
```

Whether every pixel has reached [WebGPUPathTracer#maxSamples](WebGPUPathTracer#maxSamples) and an attached denoiser
has finished, as of the last measurement. Always false while rendering indefinitely.


### .transmissiveBackground

```js
transmissiveBackground: number = TRANSMISSIVE_BACKGROUND_OVERLAY
```

How the background is treated behind transmissive surfaces. One of
`TRANSMISSIVE_BACKGROUND_OVERLAY`, `TRANSMISSIVE_BACKGROUND_ENVIRONMENT`, or
`TRANSMISSIVE_BACKGROUND_TRANSPARENT`.


### .filterGlossyFactor

```js
filterGlossyFactor: number = 1
```

Blurs sharp reflections seen through rough surfaces to suppress fireflies. Higher values
remove more noise and more detail.

> [!NOTE]
> `0` disables the filter.

### .multipleImportanceSampling

```js
multipleImportanceSampling: boolean = true
```

Whether to combine light sampling and bsdf sampling with MIS. Disabling it makes lights
noticeably noisier.


### .clampDirect

```js
clampDirect: number = 0
```

Upper bound on the contribution of a directly lit path segment, for suppressing fireflies.

> [!NOTE]
> `0` disables the clamp. Clamping darkens the image and biases the result.

### .clampIndirect

```js
clampIndirect: number = 10
```

Upper bound on the contribution of an indirectly lit path segment, for suppressing
fireflies.

> [!NOTE]
> `0` disables the clamp. Clamping darkens the image and biases the result.

### .fadeState

```js
readonly fadeState: number
```

Progress of the fade from the low resolution preview to the full render, from 0 to 1.


### .lowResTarget

```js
readonly lowResTarget: Texture
```

The low resolution preview rendered while [WebGPUPathTracer#renderDelay](WebGPUPathTracer#renderDelay) elapses.


### .lowResMode

```js
readonly lowResMode: boolean
```

Whether the tracer is currently rendering the low resolution preview.


### .compiling

```js
readonly compiling: boolean
```

Whether the kernels are compiling, such as after the scene or material changes. Nothing new
renders until they finish and the canvas keeps the last frame, so an app may draw its own
preview in the meantime.


### .textureAtlas

```js
readonly textureAtlas: AtlasTexture
```

The atlas every scene texture is packed into for the kernels to sample.


### .minSamples

```js
minSamples: number = 1
```

Average samples per pixel the full resolution render must reach before it is faded in.


### .renderDelay

```js
renderDelay: number = 16
```

Milliseconds to show the low resolution preview for after a reset.


### .fadeDuration

```js
fadeDuration: number = 250
```

Milliseconds taken to cross fade from the preview to the full render.


### .dynamicLowRes

```js
dynamicLowRes: boolean = true
```

Whether to render a low resolution preview while the camera is moving, sized to the pixels a frame of
[WebGPUPathTracer#frameBudget](WebGPUPathTracer#frameBudget) can render.


### .adaptiveFrameBudget

```js
adaptiveFrameBudget: boolean = true
```

Whether [WebGPUPathTracer#frameBudget](WebGPUPathTracer#frameBudget) is adjusted to keep each
[WebGPUPathTracer#renderSample](WebGPUPathTracer#renderSample) call near [WebGPUPathTracer#targetFrameTime](WebGPUPathTracer#targetFrameTime) of
GPU time. Requires a renderer created with `trackTimestamp: true`.


### .targetFrameTime

```js
targetFrameTime: number = 16
```

GPU time in milliseconds per frame targeted by [WebGPUPathTracer#adaptiveFrameBudget](WebGPUPathTracer#adaptiveFrameBudget).


### .renderScale

```js
renderScale: number = 1
```

Resolution the path tracer renders at, as a fraction of the canvas size. Lowering it
converges faster at the cost of detail, and pairs with an upscaler.


### .interpolateDisplay

```js
interpolateDisplay: boolean = true
```

Whether the render is interpolated when drawn to a canvas of a different size, such as with a
[WebGPUPathTracer#renderScale](WebGPUPathTracer#renderScale) below one or during the low resolution preview. Set to `false` to show
each rendered pixel as is. Not used by an upscaler.


### .synchronizeRenderSize

```js
synchronizeRenderSize: boolean = true
```

Whether to track the canvas size automatically. Set to `false` to drive the render
size with [WebGPUPathTracer#setSize](WebGPUPathTracer#setSize).


### .renderToCanvas

```js
renderToCanvas: boolean = true
```

Whether [WebGPUPathTracer#renderSample](WebGPUPathTracer#renderSample) draws the result to the current render
target, the canvas by default. Set to `false` to only accumulate, as when baking to a
texture written with [WebGPUPathTracer#renderTo](WebGPUPathTracer#renderTo).


### .generateMissingAttributes

```js
generateMissingAttributes: boolean = true
```

Whether to generate the attributes in [WebGPUPathTracer#commonAttributes](WebGPUPathTracer#commonAttributes) on
geometry that is missing them when the scene is set.


### .commonAttributes

```js
commonAttributes: Array<string> = [ 'normal', 'tangent' ]
```

Vertex attributes every geometry is expected to provide.


### .stableNoise

```js
stableNoise: boolean = true
```

Whether to restart the random sequence on reset so a given camera always produces the
same image.


### .pause

```js
pause: boolean = false
```

Whether to stop accumulating samples. The last image keeps being presented.


### .constructor

```js
constructor( renderer: WebGPURenderer )
```

### .getSampleCountsAsync

```js
async getSampleCountsAsync(): Promise<SampleCounts>
```

Measures the per pixel sample counts. Use `finished` for convergence checks and `avg` to display.

> [!NOTE]
> The counts are reduced on the GPU and read back, so only call this when the numbers are needed.

### .setMultipleImportanceSampling

```js
setMultipleImportanceSampling( value: boolean ): void
```


### .setDenoiser

```js
setDenoiser( denoiser: OIDNDenoiser | null ): void
```

Attaches a denoiser, run once the render settles and displayed in place of the raw image.
Settings live on the instance. Pass null to remove it. The render restarts when the auxiliary
buffers it needs are added or dropped.


### .setUpscaler

```js
setUpscaler( upscaler: FSRUpscaler | null ): void
```

Attaches an upscaler, run before the image is presented so the render can happen below the
canvas resolution. Settings live on the instance. Pass null to remove it.


### .setScene

```js
async setScene( scene: Scene, camera: Camera ): Promise<void>
```

Captures the scene and camera and builds the acceleration structures the kernels trace
against. Call this once, then use the `update*` functions for later changes. Rendering pauses
on the last frame until the scene is ready.

> [!NOTE]
> Missing geometry BVHs are built in the workers set with [WebGPUPathTracer#setBVHWorker](WebGPUPathTracer#setBVHWorker), or else on
>   the main thread, which blocks for large scenes. Skinned mesh BVHs are always built on the main thread.

### .setBVHWorker

```js
setBVHWorker( WorkerConstructor: function | null ): void
```

Sets the worker class [WebGPUPathTracer#setScene](WebGPUPathTracer#setScene) builds the mesh geometry BVHs with, such as
`GenerateMeshBVHWorker` from three-mesh-bvh, so the page is not blocked. Several are created and
disposed per call so geometries build in parallel. They're built on the main thread without one.


### .setRandom

```js
setRandom( random: Object ): void
```

Replaces the random number generator and recompiles the kernels.


### .setCamera

```js
setCamera( camera: Camera ): void
```

Replaces the camera the rays are generated from. Cameras with a `getCameraRayFn`, such as
`PhysicalCamera` and `EquirectCamera`, provide their own ray generation, and optionally
`getRayOriginBounds( box, boundsToWorld )`, the bounds of where their rays start in camera space.
Its WGSL `getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray ) -> bool` receives the
pixel to render and a `[ 0, 1 )` random sample for the point within it, and returns false to skip
the pixel.


### .updateMaterials

```js
updateMaterials(): void
```

Re-reads the material properties and textures from the scene. Call after changing any
material.


### .updateTransforms

```js
updateTransforms(): void
```

Re-reads the world matrices from the scene. Call after moving any object.

> [!NOTE]
> Changing geometry requires [WebGPUPathTracer#setScene](WebGPUPathTracer#setScene) instead, since the BVH
>   must be rebuilt.

### .updateCamera

```js
updateCamera(): void
```

Re-reads the camera transform and projection. Call after moving the camera.


### .updateEnvironment

```js
updateEnvironment(): void
```

Re-reads `scene.environment` and `scene.background`, along with their intensity, rotation,
and blur.


### .updateLights

```js
updateLights(): void
```

Re-collects the lights in the scene. Call after adding, removing, or changing one.


### .setSize

```js
setSize( x: number, y: number ): void
```

Sets the resolution the path tracer renders at. Only used when
[WebGPUPathTracer#synchronizeRenderSize](WebGPUPathTracer#synchronizeRenderSize) is `false`.


### .reset

```js
reset(): void
```

Discards the accumulated image and starts over. The `update*` functions call this for you.


### .renderSample

```js
renderSample(): void
```

Accumulates one round of samples and presents the result to the canvas. Call once per frame.


### .renderTo

```js
renderTo(
	target = null: RenderTarget | null,
	{
		output?: 'beauty' | 'accumulated',
		resize?: boolean,
	}
): void
```

Draws the render into a render target, or the canvas when `null`. "beauty" is the image as
[WebGPUPathTracer#renderSample](WebGPUPathTracer#renderSample) presents it, and "accumulated" is the averaged samples alone.
Targets are resized to the output's size unless "resize" is false, in which case an upscaler
upscales to the target's size. Targets receive linear values, clamped in half float targets.

> [!NOTE]
> "beauty" blends, so it needs a blendable target format such as half float.

### .renderDebugBounds

```js
renderDebugBounds(
	{
		// Count the top level object bounding boxes.
		displayTLAS = true: boolean,

		// Count the per object geometry bounding boxes.
		displayBLAS = true: boolean,

		// Only count boxes in front of the nearest   hit, so occluded
		// boxes do not contribute. Culling and material transparency
		// are honored.
		stopAtSurface = false: boolean,

		// Node count that saturates to full heat.
		saturationCount = 64: number,
	}
): void
```

Draws a heatmap of how many BVH bounding boxes each camera ray intersects, for diagnosing
box overlap and traversal cost. Hotter pixels traverse more nodes.


### .renderTextureAtlas

```js
renderTextureAtlas( layer = 0: number ): void
```

Draws one layer of the texture atlas to the canvas, for debugging texture packing.


### .renderSampleDensity

```js
renderSampleDensity(): void
```

Draws a heatmap of the per pixel sample counts, for spotting pixels that converge slowly.

> [!NOTE]
> Measures on every call and draws with the previous result, since the readback lands a
>   frame later.

### .renderAuxBuffer

```js
renderAuxBuffer( buffer = 'albedo': 'albedo' | 'normal' ): void
```

Draws the albedo or normal auxiliary buffer accumulated for the denoiser, for checking what
it is given. Nothing is drawn until a denoiser that uses them is attached.


### .dispose

```js
dispose(): void
```

Frees every GPU resource held by the tracer. An attached denoiser or upscaler isn't disposed.


### .getRenderTime

```js
getRenderTime(): number
```

Milliseconds spent rendering samples since the last reset.


## SampleCounts


### .min

```js
min: number
```

Lowest sample count of any pixel.

### .max

```js
max: number
```

Highest sample count of any pixel.

### .avg

```js
avg: number
```

Mean sample count across the image.

### .finished

```js
finished: number
```

Share of the pixels done sampling, at `maxSamples`.

### .samplesPerSecond

```js
samplesPerSecond: number
```

Mean samples accumulated per second of render time since the last reset.

### .renderTime

```js
renderTime: number
```

Milliseconds spent rendering samples since the last reset.

### .elapsedTime

```js
elapsedTime: number
```

Milliseconds since rendering started after the last reset, including pauses but
  not the time the page is hidden.
