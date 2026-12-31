# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](http://keepachangelog.com/en/1.0.0/)
and this project adheres to [Semantic Versioning](http://semver.org/spec/v2.0.0.html).

## Unreleased
### Added
- WebGPUPathTracer: `Object3D.visibleToCameraRays`, set to false to hide an object from the camera, directly and through glass. It still casts shadows and shows in reflections.
- WebGPUPathTracer: `DirectionalLight.radius`, the angular radius of the light's disk in radians, for soft shadows.
- WebGPUPathTracer: "maxDiffuseBounces", "maxGlossyBounces" and "maxTransmissiveBounces", limiting each kind of bounce within "maxBounces", as in Cycles.
- WebGPUPathTracer: Thin walled scattering, like leaves or paper, following "KHR_materials_scatter", with `MeshPhysicalMaterial.scatterStrengthMap` and `multiscatterColorMap`.
- WebGPUPathTracer: Support for `MeshPhysicalMaterial.retroreflectivity`, with a `retroreflectivityMap`, following "KHR_materials_retroreflection".
- OIDNDenoiser: Support for OIDN 3's spatial model, which takes about 40% less time and also denoises the alpha of transparent backgrounds. Pass its weights as "auxWeightsUrl" with "oidn-webgpu" 0.8.0-alpha.1.

### Changed
- WebGPUPathTracer: Requires three.js r188. Frame times are measured with three's GPUTimer, so the renderer no longer needs `trackTimestamp`.
- WebGPUPathTracer: The low resolution preview cross fades into the full render rather than the render fading in over it, so partially transparent pixels no longer pop when the fade ends.
- WebGPUPathTracer: The wavefront spawns, places and queues camera rays in one kernel rather than two, which renders faster.
- WebGPUPathTracer: Each wavefront pass starts new paths and traces before resolving them, so the first pass after a camera move no longer goes unused and the low resolution preview renders the same image in one pass fewer.
- WebGPUPathTracer: "maxBounces" defaults to 12 rather than 15, with 4 diffuse, 4 glossy and 12 transmission bounces, as in Cycles' defaults.
- OIDNDenoiser: Requires "oidn-webgpu" 0.7.1. Takes "loadDenoiser" in place of the deprecated "initUNetFromURL", and the "maxTileSize" and "dynamicTile" options are removed since the library now sizes its own tiles.
- OIDNDenoiser: The denoised image fades in over "fadeDuration" once it's finished, rather than appearing tile by tile. Set it to 0 for the tiles.
- WebGPUPathTracer: Surfaces read only the material fields they use rather than copying the whole material, which renders slightly faster.
- WebGPUPathTracer: The wavefront's first pass after a camera move starts its paths without the pixel queue.
- WebGPUPathTracer: "updateMaterials" rebuilds the emissive light tree only when an object starts or stops emitting or its emission strength changes, so editing other material properties is faster.
- WebGPUPathTracer: The wavefront no longer keeps CPU copies of its GPU buffers, which saves up to roughly 200 MB of memory.
- WebGPUPathTracer: The wavefront kernels run only over the path slots with work, kept in lists, which renders faster.
- WebGPUPathTracer: "renderSample" queues up to three calls' work on the GPU, and calls past that add no samples.
- WebGPUPathTracer: The wavefront's paths only hold the data the scene's materials need, which uses less memory and renders faster.
- WebGPUPathTracer: Textures are filtered with hardware samplers where possible, which renders slightly faster.
- WebGPUPathTracer: Simpler Sobol sampling code, which compiles faster.

### Fixed
- WebGPUPathTracer: Scenes with a FogVolumeNodeMaterial crashing.
- WebGPUPathTracer: Shading models whose material has no "graphIndex" failing to compile on the wavefront backend.
- WebGPUPathTracer: Scenes with more than one light rendering a different image on each page load, even with "stableNoise".
- WebGPUPathTracer: Glass with strong normal maps refracting some rays back out the side they arrived from.
- WebGPUPathTracer: Glass with clearcoat or sheen adding energy, since the layers did not dim the light transmitted through them.
- WebGPUPathTracer: `dispose()` during a pending `setScene()` setting the scene up on the disposed tracer, which then rejected.
- WebGPUPathTracer: NaN pixels where a ray crosses an area light from a point no light or environment reaches, as with "environmentIntensity" at 0.
- WebGPUPathTracer: Packing textures used by node material graphs could add duplicate atlas entries on every sample.
- WebGPUPathTracer: The megakernel taking one sample per frame when the low resolution preview renders at full size.
- WebGPUPathTracer: "useMegakernel" resetting the bounce limits.
- WebGPUPathTracer: The low resolution preview fading out before every pixel has rendered, leaving empty tiles or a black image after a reset.
- WebGPUPathTracer: Wavefront renders with a "maxSamples" of 1 stopping before every pixel had a sample.
- WebGPUPathTracer: Normal and bump maps lighting surfaces from behind.
- WebGPUPathTracer: Emissive meshes and area lights close behind transmissive objects hidden with "visibleToShadowRays" being counted almost twice.
- WebGPUPathTracer: "frameTime" counting time spent on the update before it, which kept the adaptive frame budget too low.

## [0.0.31] - 2026.12.10
### Changed
- WebGPUPathTracer: Requires three-mesh-bvh 0.10.1.

### Fixed
- WebGPUPathTracer: Morph targets being ignored on meshes that aren't skinned.
- WebGPUPathTracer: Failing to compile in Firefox, which doesn't accept storage textures as function arguments.
- WebGPUPathTracer: Textures on the "uv1" channel sampling as a single texel.
- WebGPUPathTracer: Opaque materials cutting out the texels of their textures with zero alpha.
- WebGPUPathTracer: Meshes sharing an index buffer rendering with missing geometry.
- WebGPUPathTracer: Skinned meshes and meshes sharing an index buffer with multiple materials rendering with only their first material.

## [0.0.30] - 2026.12.03
### Fixed
- WebGPUPathTracer: "adaptiveFrameBudget" not adapting with three.js r188, which replaces the renderer's "trackTimestamp" with "GPUTimer".

## [0.0.29] - 2026.12.03
### Added
- WebGPUPathTracer: Support for bump maps, with "bumpScale" as a height in object units.
- WebGPUPathTracer: "interpolateDisplay", set to false to show the render without interpolation when it's drawn at a different size than the canvas.
- WebGPUPathTracer: "renderTime" and "elapsedTime" in the sample counts, the milliseconds spent rendering and the milliseconds since rendering started.
- WebGPUPathTracer: Emissive surfaces are sampled as lights, picked with a light tree by their power and distance, so scenes lit by emissive geometry converge much faster. Node materials' "emissiveNode" graphs are sampled too.
- WebGPUPathTracer: "renderTo", which draws the render into a render target or the canvas, either as presented with the "beauty" output or as the "accumulated" samples alone.
- WebGPUPathTracer: Support for render target textures as the scene's environment, copied on "updateEnvironment".
- WebGPUPathTracer: "finished" in the sample counts, the share of pixels done sampling, which "complete" waits on.
- WebGPUPathTracer: Node materials' TSL graphs, including MaterialX materials, are path traced, with their textures sampled from the texture atlas. See the "WebGPUPathTracer" docs for the limitations.
- React Three Fiber components from "three-gpu-pathtracer/r3f": "WebGPUPathTracer", which renders the fiber scene and takes the path tracer's settings and events as props, "Denoiser" and "Upscaler", which attach a denoiser or upscaler instance the app owns, and the "usePathTracer" hook.

### Changed
- WebGPUPathTracer: "setScene" returns a promise that resolves once the scene renders, since three-mesh-bvh writes the scene data asynchronously. Rendering pauses on the last frame until then. It builds the mesh BVHs in the workers set with "setBVHWorker", replacing "setSceneAsync".
- WebGPUPathTracer: A camera's "getCameraRay" function takes the pixel and a [0, 1) random sample for the point within it, "( pixel, sample, resolution, ray )", in place of the jittered uv, so a camera knows exactly which pixel it renders.
- WebGPUPathTracer: Renamed the material models to shading models, "ShadingModel" and "GLTFShadingModel", set with "setShadingModel".
- ShadingModel: The ray traversal, medium stack and kernels read hit opacity, volumes, dispersion, matte and the denoiser guides through the shading model's functions, so a custom shading model's material and surface record structs only need the fields its own functions read. The base "ShadingModel" is a minimal diffuse model, and the glTF material lives in "GLTFShadingModel".
- WebGPUPathTracer: Requires three-mesh-bvh 0.10.0. Shadow rays end their traversal at the first opaque hit.
- WebGPUPathTracer: "setSize" updates the camera, so camera ray functions that depend on the render size follow it.
- WebGPUPathTracer: Vertex colors are only stored on the GPU when the scene has them, reducing memory use.
- WebGPUPathTracer: Russian roulette starts at the second vertex, as in Cycles, so paths end sooner and samples are cheaper.
- WebGPUPathTracer: The wavefront path tracer rebuilds its pixel queue after each pass, skipping finished pixels and the ones the camera declines and sampling the pixels that fall behind first, so renders with "maxSamples" finish sooner and more evenly. The queue shrinks with the render size, except during the low res preview.
- WebGPUPathTracer: The render fades in over the low res preview, which shows through the pixels the render hasn't reached yet. With a "minSamples" of 0 the preview stays until every pixel has a sample.
- WebGPUPathTracer: The samples accumulate in place in a single float array texture rather than two RGBA float targets, halving the memory they use.
- WebGPUPathTracer: The environment's importance sampling is built on the GPU, which is much faster.
- WebGPUPathTracer: The wavefront path tracer sizes its path slots to the pixels left to sample, so renders with "maxSamples" finish up to 20% sooner.
- WebGPUPathTracer: The megakernel renders several samples per "renderSample" call when the whole frame fits in "frameBudget".
- WebGPUPathTracer: The megakernel indexes each pixel's random sequence by its own sample count, as the wavefront does.
- WebGPUPathTracer: The megakernel measures its sample counts on the GPU, as the wavefront does.
- WebGPUPathTracer: Random samples only compute the Sobol dimensions they use, so the megakernel renders up to 5% faster.
- WebGPUPathTracer: The fog, subsurface, clearcoat, sheen, iridescence, anisotropy and transmission code, including thin walls and dispersion, and the emissive light sampling, is only compiled into the kernels when a material uses it, so scenes without them render faster.
- WebGPUPathTracer: The wavefront path tracer sorts its paths by material graph before shading, so scenes with many graphs render up to 1.7x faster.
- WebGPUPathTracer: Dispersion samples its wavelengths over 380 to 780 nm in proportion to their visible brightness, as Cycles does, reducing color noise.
- WebGPUPathTracer: "dispose" no longer disposes the attached denoiser and upscaler.
- WebGPUPathTracer: Adding or removing textures and IES profiles no longer recompiles the kernels in "updateMaterials" and "updateLights".
- WebGPUPathTracer: Materials are kept in scene order, so a scene builds the same kernels on every load and the browser's shader cache skips recompiling them.

### Removed
- WebGPUPathTracer: "setSceneAsync". Use "setScene", which uses the workers when they're set.
- WebGPUPathTracer: "lowResScale" and "adaptiveDynamicRes". The low res preview is always sized to the pixels a frame of "frameBudget" can render.
- WebGPUPathTracer: "asyncCompile". The kernels always compile asynchronously, so nothing new renders while "compiling" is true.
- WebGPUPathTracer: "target". Use "renderTo" to draw the render into a render target.
- WebGLPathTracer, along with "PathTracingRenderer", "QuiltPathTracingRenderer", "PathTracingSceneGenerator", "PhysicalPathTracingMaterial", "BlurredEnvMapGenerator", "DenoiseMaterial" and "AmbientOcclusionMaterial" from "three-gpu-pathtracer". Use "WebGPUPathTracer" and "BlurredEnvMapGenerator" from "three-gpu-pathtracer/webgpu".
- The "xatlas-web" peer dependency.
- WebGPUPathTracer: The material "castShadow" field, which had no effect. Use "visibleToShadowRays" on the object.

### Fixed
- WebGPUPathTracer: Cube map environments and backgrounds throwing an error.
- WebGPUPathTracer: Setting an ArrayCamera throwing an error.
- WebGPUPathTracer: Changing "transmissiveBackground" not restarting a finished render.
- WebGPUPathTracer: "getRenderTime" and "samplesPerSecond" counting the time spent paused, finished, with the page hidden or between "renderSample" calls, such as after "maxSamples" is reached and then raised.
- WebGPUPathTracer: Renders with "stableNoise" disabled reusing nearly the same random sequence after each reset.
- WebGPUPathTracer: Rays parallel to an axis missing bounds they lie on the face of.
- WebGPUPathTracer: "reset" restoring an old "frameBudget" when "adaptiveFrameBudget" is off.
- WebGPUPathTracer: Alpha test not working correctly when "transparent" is not set.
- WebGPUPathTracer: The wavefront path tracer failing to compile in Safari.
- WebGPUPathTracer: Materials without a "color" field, such as NodeMaterial and ShaderMaterial, throwing an error.
- WebGPUPathTracer: "sheenRoughnessMap" being read from the red channel instead of alpha.
- WebGPUPathTracer: Dark background and clear colors rendering darker than set, quantized to 8 bits.
- WebGPUPathTracer: Fireflies around small bright areas of the environment map, which is now importance sampled with the bilinear filtering it's read with.
- WebGPUPathTracer: Pixels staying flagged as active after a smaller frame budget drops their path.
- WebGPUPathTracer: The megakernel's adaptive frame budget overshooting "targetFrameTime" in heavy scenes and alternating between one and two samples per frame in light ones.
- WebGPUPathTracer: The triangles of a BatchedMesh's geometries being mixed together.
- WebGPUPathTracer: "stableNoise" not always rendering the same noise.
- WebGPUPathTracer: Never rendering with "dynamicLowRes" off and a "renderDelay".
- WebGPUPathTracer: Anisotropic materials losing energy and rendering darker as "anisotropy" increases.
- WebGPUPathTracer: An error thrown when it's disposed right after being created, such as in React's StrictMode.
- WebGPUPathTracer: Dark colors in sRGB textures banding, since the texture atlas stored them decoded to linear in 8 bits.
- WebGPUPathTracer: Calling "updateMaterials" while "setScene" is building hiding every object in the new scene.
- WebGPUPathTracer: Light through transmissive objects hidden with "visibleToShadowRays" being counted twice.

## [0.0.28] - 2026.11.02
### Added
- WebGPUPathTracer: "setBVHWorker" and "setSceneAsync" to build the mesh BVHs in workers without blocking the page.
- WebGPUPathTracer: A "complete" event and flag once every pixel has reached "maxSamples" and the denoiser, if any, has run.
- WebGPUPathTracer: A "progress" event with the stage the render is in, "building", "compiling", "rendering" or "denoising", and how far along it is.
- WebGPUPathTracer: "renderToCanvas" flag to skip drawing the result to the render target.
- OIDNDenoiser: An "error" event when a pass started by "update" fails, such as the weights failing to download, and a "progress" event as each tile finishes.
- WebGPUPathTracer: The scene data is available to kernels and camera ray functions through the TSL context as "bvhData".
- WebGPUPathTracer: "renderAuxBuffer" draws the albedo or normal auxiliary buffer given to the denoiser.
- WebGPUPathTracer: "adaptiveFrameBudget" and "targetFrameTime" to tune "frameBudget" toward a GPU frame time, measured as "frameTime". Enabled by default, and requires a renderer created with "trackTimestamp". A reset restores the budget from before the last pixels of a capped render finished.
- WebGPUPathTracer: "adaptiveDynamicRes" adjusts "lowResScale" to the pixels a frame of "frameBudget" can render.
- WebGPUPathTracer: Subsurface scattering through volumes, with "scatterStrength", "multiscatterColor" and "scatterAnisotropy" material properties following the "KHR_materials_scatter" proposal, and "maxSubsurfaceBounces".
- WebGPUPathTracer: A medium stack, so nested and overlapping volumes, like liquid in a glass, absorb and scatter together, including when the camera is inside one.
- WebGPUPathTracer: "FogVolumeMaterial" support, with light sampled inside the fog, shadows through it, a "scatterAnisotropy" phase setting, and "maxFogBounces", single scattering by default as in Cycles.
- FogVolumeNodeMaterial: A fog volume material for the WebGPU path tracer that also renders as haze when rasterized.

### Changed
- WebGPUPathTracer: Requires three.js r187, which binds every storage buffer as an array.
- WebGPUPathTracer: Sobol is the default random strategy instead of Blue Dither.
- WebGPUPathTracer: "renderDelay" defaults to 16 and "fadeDuration" to 250, and the fade starts once the average pixel reaches "minSamples", so the full render shows sooner after the camera stops.
- OIDNDenoiser: Uses "oidn-webgpu" 0.6.0, the renamed "oidn-web" package, and paces denoising tiles to display frames.
- OIDNDenoiser: The albedo and normal auxiliary buffers are accumulated by the path tracer from the first scatter of every sample instead of rasterized, so they match the image under depth of field and transparency. "setScene" is gone and "update" takes the auxiliary buffer.
- AtlasTexture: Pages grow to the device texture size limit instead of 4096, so larger textures are no longer downsampled.
- WebGPUPathTracer: Pixels a camera declines count as finished once "maxSamples" is set.
- WebGPUPathTracer: Kernels are compiled asynchronously before the first render, so the page no longer freezes while they compile.
- WebGPUPathTracer: "updateEnvironment" no longer rebuilds an unchanged environment map on every call.
- WebGPUPathTracer: Shadow rays pass through partially transparent surfaces, attenuated by their opacity, and stop at the first opaque hit.

### Fixed
- WebGPUPathTracer: Rough transmission at the critical angle producing a NaN direction, which could stall the GPU for minutes inside subsurface scattering volumes.
- WebGPUPathTracer: Diffuse surfaces losing energy when "specularIntensity" or "specularColor" is lowered.
- WebGPUPathTracer: Light through partially transparent objects hidden with "visibleToShadowRays" no longer being counted twice.
- WebGPUPathTracer: Environment map importance sampling accuracy.
- WebGPUPathTracer: Nearest filtered environment and background textures no longer fail to compile.
- WebGPUPathTracer: "setSceneAsync" no longer leaves geometry unusable when its attributes share a buffer, as in glTF files.
- WebGPUPathTracer: Path buffers being reallocated on every reset for the low resolution preview.
- WebGPUPathTracer: NaN pixels next to thin area lights.
- WebGPUPathTracer: Diffuse surfaces losing indirect light when viewed almost head-on.
- WebGPUPathTracer: Area and environment light being lost at the last bounce.
- WebGPUPathTracer: Transmissive volumes being tinted by the square of their color, now matching Blender.
- PathTracingSceneGenerator: ReferenceError when regenerating a scene whose geometry hasn't changed.

## [0.0.27] - 2026.10.08
### Added
- WebGPUPathTracer: Support for three.js' SunLight.
- WebGPUPathTracer: Support for a "visibleToCameraRays" flag on area lights to make them visible to the camera.
- WebGPUPathTracer: Support for render target textures.

### Changed
- WebGPUPathTracer: Lights are chosen for sampling by their estimated contribution rather than uniformly, reducing noise in scenes with many lights.
- WebGPUPathTracer: One sided surfaces block light from both sides. Objects can opt out of casting shadows with a "visibleToShadowRays" flag.

### Fixed
- WebGPUPathTracer rendering black after changing "maxBounces" or "maxTransparentBounces" once the render had settled.
- Memory leak on every reset, scene change, and dispose from compute kernels never being released.
- FSRUpscaler leaking GPU resources each time it was attached to the path tracer.
- WebGPUPathTracer.dispose not disposing the materials of its full screen quads.
- WebGPUPathTracer crashing on multi-material meshes with null material slots. The groups are now skipped.

## [0.0.26] - 2026.09.29
### Fixed
- Import missing a file extension that broke loading the WebGPU path tracer from a CDN.

## [0.0.25] - 2026.09.28
### Added
- WebGPUPathTracer, available from "three-gpu-pathtracer/webgpu".

### Changed
- Minimum three.js version is now r185.
- Deprecated WebGLPathTracer. It will be removed in a future release.

## [0.0.24] - 2026.02.21
### Fixed
- Case where the background alpha was not set correctly when changing the scene background.
- Alpha map texture transform not being respected.
- WebGLPathTracer.dispose throwing an error.

### Changed
- Minimum three.js version is now r180.
- Changed use of RGBELoader to HDRLoader.

## [0.0.23] - 2024.06.07
### Added
- Support for CubeTexture environments and backgrounds.
- Material is compiled asynchronously to avoid blocking the browser. No rendering will occur until the material is ready.

### Fixed
- Corner case where marking a mesh as non-visible would not remove the geometry.
- Meshes not updating when replacing the geometry with a new one.

## [0.0.22] - 2024.05.03
### Fixed
- Non visible meshes not being hidden when path traced.

## [0.0.21] - 2024.04.29
### Fixed
- Reverted transmission BRDF function changes resulting in black artifacts.

### Added
- WebGLPathTracer class for more easily intializing a path tracer.
- Typescript definitions.

### Changed
- PathTracingRenderer, DynamicPathTracingSceneGenerator, and more classes have been deprecated in favor of WebGLPathTracer. See new README for API.
- Remove IESLoader in favor of three.js' version.

## [0.0.20] - 2024.02.21
### Fixed
- Adjust peer dependency semver for three-mesh-bvh.

## [0.0.19] - 2024.02.20
### Fixed
- Ensure materials texture is never a degenerate dimension.
- Handle completely black environment maps so they do not corrupt the image.

## [0.0.18] - 2024.02.20
### Fixed
- Transparent textures no longer have the color incorrectly premultiplied by the alpha.
- Fix rounding error issue in tiled rendering logic causing some columns and rows of pixels to not be rendered to.
- Improve hdr map info to be able to handle any texture type.
- Path tracing scene generators no longer crash when an empty scene is provided.
- Native three.js spot light not working correctly.
- Env map clamping which was causing an incorrect circle of color to display at the poles.

### Added
- Support for stratified sampling in addition to PCG and Sobol under the RANDOM_TYPE flag.

### Changed
- Rendering objects with negative scales now requires three-mesh-bvh v0.7.2

## [0.0.17] - 2024.01.18
### Added
- Support for rendering geometry with inverted scales.

### Changed
- Upgrade to three-mesh-bvh v0.7.0.
- AreaLights no longer render the light surface.
- Disabled sobol sampling functionality related to MacOS crashes. It can be re-enabled with the FEATURE_SOBOL define flag.

### Fixed
- Models with a negative scale not rendering correctly.
- Renderer crashing on MacOS devices.
- Renderer crashing on Android devices.
- Rendering not working at all on iOS devices due to lacking support for linearly interpolated Float32 textures.

## [0.0.16] - 2023-07-21
### Fixed
- Reverted change that caused NaN values on some hardware.

## [0.0.15] - 2023-05-20
### Fixed
- Missing file extension.

### Added
- `CompatibilityDetector` to determine whether the path tracer can run on the target platform.
- `DEBUG_MODE` define to PhysicalPathTracingMaterial to render out ray depth.
- `GradientMapMaterial` to map texture values to a color ramp.
- Support for copy function to `ShapedAreaLight`, `PhysicalCamera`, and `PhysicalSpotLight`.

### Changed
- Fog hits no longer count as transparent surface bounces.
- Remove precision workaround for Equirect map.
- Significant refactoring to make more effective use of structs.

## [0.0.14] - 2023-03-05
### Added
- Support for volumetric fog material.
- Disable sampling of the environment map if env intensity is set to 0.0 to improve direct light sampling rate.

### Changed
- Base color is now applied both on the way in and out of a transmissive material.
- Improved performance of env map CDF processing.

### Fixed
- Area light shapes now consistently cast shadows in MIS and non MIS mode

## [0.0.13] - 2023-02-13
### Changed
- `TRANSPARENT_TRAVERSALS` define to `transmissiveBounces` uniform.
- EquirectUniformInfo now defaults to a white environment map so lighting is present by default.
- Add "stepRayOrigin" function for reuse in the path tracer functions.

### Added
- Transmissive materials now traverse more bounces than non transmissive materials for improved quality. See `transmissiveBounces` uniform.
- Support for russian roulette path termination after 3 bounces. See the `FEATURE_RUSSIAN_ROULETTE` flag.
- QuiltPathTracingRenderer to enable rending for the Looking Glass Display.

### Fixed
- PathTracingSceneGenerator / Worker: include point lights and directional lights in the result.
- Translucent and transparent meshes incorrectly completely blocking area and punctual lights.
- Respect the Material "sheen" field.
- Incorrectly squaring the sheen term.
- Iridescence being incorrectly applied to materials.

## [0.0.12] - 2023-01-29
### Fixed
- Added workaround for Windows machines to address case where the shader compilation would fail due to arrays being passed as function arguments.

## [0.0.11] - 2023-01-05
### Fixed
- Incorrect import statement extension.

## [0.0.10] - 2023-01-04
### Fixed
- Equirect sampling CDF offset values causing env maps with 1 bright pixel to be most noticeably incorrect.
- Clearcoat roughness map values not being respected.

## [0.0.9] - 2022-12-31
### Added
- Support for `Material.flatShading` to render flat-shaded materials.
- Support for randomization using Owen-scrambled and shuffled Sobol values enabling sample stratification and image in fewer samples.
- Support for directional lights, point lights.

### Fixed
- Roughness and metalness maps not being assigned correctly.
- Case where textures using shared "Source" with different encodings were not treated as unique.
- Spot Lights no longer have a dark hot spot.

### Changed
- Move "random" functions around.

## [0.0.8] - 2022-12-11
### Fixed
- Three.js semver package version.
- Removed 3 texture sampler units to add room for future features, background map.
- Texture memory leak in `BlurredEnvMapGenerator`.
- PathtracingSceneGenerator / DynamicPathTracingSceneGenerator: both generators now only include visible geometry in the result.

### Added
- `GradientEquirectTexture` class for generating an equirect background texture with a gradient.
- `AttributesTextureArray` class for storing multiple vertex attribute buffers in a sampler array to save texture units.

### Removed
- Removed `FEATURE_GRADIENT_BG` define and bgGradientTop, bgGradientBottom uniforms. Use the new GradientEquirectTexture class instead.
- PhysicalPathTracingMaterial: Removed `normalAttribute`, `tangentAttribute`, `uvAttribute`, and `colorAttribute` uniforms. Use `attributesArray` to store those parameters, instead.
- `MaterialsTexture.setSide` function.

### Changed
- `MaterialsTexture` automatically uses the specified material side unless the object is transmissive - in which case double-sided is used.
- Used textures are now reduced to just those with unique sources.
- `PhysicalPathTracingMaterial.uniforms.environmentRotation` from a `Matrix3` to a `Matrix4`.
- Updated three-mesh-bvh to v0.5.19.
- Rework application of Fresnel based on Joe Shutte's Disney BSDF writeup resulting in improve handling of metalness brightness.
- Use a 1.1 fresnel by default for plastics since it matches GlTF models more exactly.

## [0.0.7] - 2022-10-15
### Added
- DenoiseMaterial based on "glslSmartDenoise" to smooth the final render.
- Support for vertex colors.
- Support for attenuated transmission.
- PathTracingRenderer.alpha: Docs specifying premuliplied alpha behavior.
- Support for thin film transmission.

### Fixed
- Diffuse materials looking too dark.
- Specular sampling to use perceptual roughness.
- Default specular and ior values to match three.js.

### Changed
- Opacity support now requires setting `material.transparent` to true.

## [0.0.6] - 2022-08-06
### Added
- Support for sheen parameter support
- Support for iridescence parameter support
- Support for lights to the DynamicPathTracingGenerator
- Support for circular area lights
- Support for spot lights
- Add support for specular color and intensity control
- Support for IES Profiles on the new "PhysicalSpotLight" class
- IESLoader for loading IES profiles as textures

### Changed
- PhysicalPathTracingMaterial: Default "environment intensity" from 2.0 to 1.0.

### Fixed
- White hotspots at some glancing angles.

## [0.0.5] - 2022-07-16
### Added
- Support for equirect rendering with EquirectCamera.
- Support for area lights.
- Support for threejs compatible texture transforms.
- Support for Clearcoat properties.
- Support for arrays of objects passed to pathtracer scene generator.

### Fixed
- Black renders on M1 Safari devices.
- Camera ray direction recision issues when scrolling far from the origin.

## [0.0.4] - 2022-06-12
### Fixed
- Textures not working correctly on Pixel 6 due to an issue with `floatBitsToInt`.
- `PathTracingRenderer.alpha` not being able to be changed after rendering.
- Improved reflective behavior for perfectly smooth surfaces.
- Case where partially transparent objects would cast full shadows.

### Added
- Support for material alpha map.
- Ability to disable casting of shadows.
- Support for rendering with Orthographic cameras.
- Support for texture transform properties per texture.

## [0.0.3] - 2022-05-22
### Fixed
- Some black artifacts when rendering with depth of field.
- `DynamicPathTracingSceneGenerator.reset` not correctly resetting the class resulting in errors when calling "generate" again.

### Changed
- Materials to use a texture instead of uniforms to cut down on max uniform errors.
- `SUPPORT_DOF` no longer needs to be explicitly set and will be toggled automatically based on the bokeh size parameter.
- Removed direct support for environment blur with addition of MIS. Instead use `BlurredEnvMapGenerator` to preblur an environment map.
- Antialiasing jitter is now performed per ray in the shader instead of via camera position jitter for improved AA.
- `GRADIENT_BG` define option to `FEATURE_GRADIENT_BG`

### Added
- Support for "matte" material flag.
- Support for Multiple Importance Sampling for the envionment map and an associated "FEATURE_MIS" flag.
- `BlurredEnvMapGenerator` to blur environment maps.
- Support for rendering transparent backgrounds.

### Removed
- Support for gradient environment colors. Use a `DataTexture`, instead.

## [0.0.2] - 2022-04-26
### Added
- Support for material sidedness which must be set explicitly on the material uniforms. See `MaterialStructUniform.side` for more information.
- `DynamicPathTracingSceneGenerator` to support skinned and morph target meshes.
- A `PhysicalCamera` instance and associated shader uniforms and updates to support camera depth of field and shaped bokeh.
- `PathTracingSceneWorker` as separate from the synchronous `PathTracingSceneGenerator` to support more build processes.
- Support for morph target, skinned meshes to scene generators.

### Changed
- `PhysicalPathTracingMaterial` to have a "bounces" uniform rather than define.
- `PathTracingSceneGenerator` is now synchronous.

### Fixed
- Case where material arrays did not work correctly.

## [0.0.1] - 2022-04-08

Initial release with support for path tracing physically based materials with properties including metalness, transmission, roughness, opacity, alpha cutout, and more!
