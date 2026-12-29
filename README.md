# three-gpu-pathtracer

[![npm version](https://img.shields.io/npm/v/three-gpu-pathtracer.svg?style=flat-square)](https://www.npmjs.com/package/three-gpu-pathtracer)
[![build](https://img.shields.io/github/actions/workflow/status/gkjohnson/three-gpu-pathtracer/node.js.yml?style=flat-square&label=build&branch=main)](https://github.com/gkjohnson/three-gpu-pathtracer/actions)
[![docs](https://img.shields.io/badge/docs-API-blue?style=flat-square)](https://gkjohnson.github.io/tools/docs/three-gpu-pathtracer/)
[![github](https://flat.badgen.net/badge/icon/github?icon=github&label)](https://github.com/gkjohnson/three-gpu-pathtracer/)
[![twitter](https://flat.badgen.net/badge/twitter/@garrettkjohnson/?icon&label)](https://twitter.com/garrettkjohnson)
[![sponsors](https://img.shields.io/github/sponsors/gkjohnson?style=flat-square&color=1da1f2)](https://github.com/sponsors/gkjohnson/)

> [!WARNING]
> The WebGPU path tracer is not yet stable and relies on three-mesh-bvh APIs that may change between releases. Lock the three-mesh-bvh version for now.

![](./docs/banner.webp)

Path tracing project using [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh) and WebGPU compute shaders to accelerate high quality, physically based rendering on the GPU.

- Physically based materials, including transmission, dispersion, clearcoat, sheen, iridescence, anisotropy, and retroreflection.
- Subsurface scattering, thin walled scattering for surfaces like leaves and paper, and fog volumes.
- Node materials written in TSL, including MaterialX.
- Environment maps, emissive meshes, and area, spot, point, and directional lights, all sampled directly for less noise.
- Skinned, morphed, instanced, and batched meshes.
- Denoising with Open Image Denoise and upscaling with FSR.
- React Three Fiber components.

# Examples

**Setup**

[Basic glTF Setup Example](https://gkjohnson.github.io/three-gpu-pathtracer/basic.html)

[Basic Primitive Geometry Example](https://gkjohnson.github.io/three-gpu-pathtracer/primitives.html)

**Beauty Demos**

[Physically Based Materials](https://gkjohnson.github.io/three-gpu-pathtracer/index.html)

[Interior Scene w/ Equirect Rendering](https://gkjohnson.github.io/three-gpu-pathtracer/equirect.html)

[Depth of Field](https://gkjohnson.github.io/three-gpu-pathtracer/depthOfField.html)

[HDR Image](https://gkjohnson.github.io/three-gpu-pathtracer/hdr.html)

**Features**

[Area Light Support](https://gkjohnson.github.io/three-gpu-pathtracer/areaLight.html)

[Spot Light Support](https://gkjohnson.github.io/three-gpu-pathtracer/spotLights.html)

[Denoising and Upscaling](https://gkjohnson.github.io/three-gpu-pathtracer/denoise.html)

[Skinned Meshes](https://gkjohnson.github.io/three-gpu-pathtracer/skinnedMesh.html)

[Dynamic Scene Editing](https://gkjohnson.github.io/three-gpu-pathtracer/dynamicScene.html)

[React Three Fiber](https://gkjohnson.github.io/three-gpu-pathtracer/r3f.html)

[Lightmap & AO Map Baking](https://gkjohnson.github.io/three-gpu-pathtracer/lightmap.html)

[Vertex Light Baking](https://gkjohnson.github.io/three-gpu-pathtracer/vertexBaking.html)

**Test Scenes**

[Material Test Orb](https://gkjohnson.github.io/three-gpu-pathtracer/materialOrb.html)

[Model Viewer Fidelity Scene Comparisons](https://gkjohnson.github.io/three-gpu-pathtracer/viewerTest.html)

**Tools**

[Animation Rendering](https://gkjohnson.github.io/three-gpu-pathtracer/renderVideo.html)

## Running examples locally

To run and modify the examples locally, make sure you have Node and NPM installed. Check the supported versions in [the test configuration](./.github/workflows/node.js.yml).

- To install dependencies, run `npm install`
- To start the demos run `npm start`
- Visit `http://localhost:5173/<demo-name.html>`

# Use

**Basic Renderer**

```js
import * as THREE from 'three/webgpu';
import { WebGPUPathTracer } from 'three-gpu-pathtracer/webgpu';

// init scene, camera, controls, etc

renderer = new THREE.WebGPURenderer();
renderer.toneMapping = THREE.ACESFilmicToneMapping;
await renderer.init();

pathTracer = new WebGPUPathTracer( renderer );
pathTracer.setScene( scene, camera );

animate();

function animate() {

	requestAnimationFrame( animate );
	pathTracer.renderSample();

}
```

**Blurred Environment Map**

Using a pre blurred environment map can help improve frame convergence time at the cost of sharp environment reflections. If performance is a concern then multiple importance sampling can be disabled and a blurred environment map used.

```js
import { BlurredEnvMapGenerator } from 'three-gpu-pathtracer/webgpu';

// ...

const envMap = await new HDRLoader().loadAsync( envMapUrl );
const generator = new BlurredEnvMapGenerator( renderer );
const blurredEnvMap = await generator.generate( envMap, 0.35 );
generator.dispose();

scene.environment = blurredEnvMap;

// render!

```

# API

See the [docs site](https://gkjohnson.github.io/tools/docs/three-gpu-pathtracer/) for the WebGPU API documentation.

The same documentation is also available as markdown in [API.md](./src/webgpu/API.md).

The [@react-three/fiber](https://r3f.docs.pmnd.rs/) components from "three-gpu-pathtracer/r3f" are documented in their own [README](./src/r3f/README.md) and [API.md](./src/r3f/API.md).

# Gotchas

- The project requires WebGPU.
- SpotLights, DirectionalLights, and PointLights are only supported with "multipleImportanceSampling" enabled, which is the default.
- AmbientLights, HemisphereLights, and LightProbes are ignored.
- All materials are rendered as physically based surfaces, so unlit and toon materials will not look the same as when rasterized. ShaderMaterials are not supported.
- Node materials are supported with some limitations, listed in the [API docs](./src/webgpu/API.md#webgpupathtracer).
- Changes to the scene after calling "setScene" require calling the associated update function, such as "updateMaterials" or "updateLights".

# Screenshots

<p align="center">
<img src="./docs/rover.webp" />
</p>

<p align="center">
<img src="./docs/lit-stairway.webp" />
</p>

<p align="center">
<img src="./docs/kitchen.webp" />
</p>

<p align="center">
<img src="./docs/tropical-island.webp" />
</p>

<p align="center">
<img src="./docs/coffee-maker.webp" />
</p>

<p align="center">
<img src="./docs/porsche.webp" />
</p>

<p align="center">
<img src="./docs/insight.webp" />
</p>

<p align="center">
<img src="./docs/apollo-lego.webp" />
</p>

<p align="center">
<img src="./docs/stormtroopers.webp" />
</p>

<p align="center">
<img src="./docs/tea-set.webp" />
</p>

<p align="center">
<img src="./docs/octopus-tea.webp" />
</p>

<p align="center">
<img src="./docs/sasha-ring.webp" />
</p>

<p align="center">
<img src="./docs/monster.webp" />
</p>

### Resources

[Raytracing in One Weekend Book](https://raytracing.github.io/)

[PBR Book](https://pbr-book.org/)

[knightcrawler25/GLSL-PathTracer](https://github.com/knightcrawler25/GLSL-PathTracer/)

[blender/cycles](https://github.com/blender/cycles)

[AcademySoftwareFoundation/OpenPBR](https://github.com/AcademySoftwareFoundation/OpenPBR)


