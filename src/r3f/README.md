# three-gpu-pathtracer/r3f

Components for path tracing a [@react-three/fiber](https://r3f.docs.pmnd.rs/) scene with the WebGPU path tracer.

**Examples**

[Headphones on a backdrop](https://gkjohnson.github.io/three-gpu-pathtracer/r3f.html)

# Use

## Simple

The path tracer needs a `WebGPURenderer`, initialized before the first frame.

```jsx
import { Canvas } from '@react-three/fiber';
import { WebGPURenderer } from 'three/webgpu';
import { WebGPUPathTracer } from 'three-gpu-pathtracer/r3f';

export default function App() {

	return (
		<Canvas gl={ async props => {

			const renderer = new WebGPURenderer( props );
			await renderer.init();
			return renderer;

		} }>
			<WebGPUPathTracer maxBounces={ 5 } maxSamples={ 64 }>
				<Model />
			</WebGPUPathTracer>
		</Canvas>
	);

}
```

Any settable property of the path tracer can be set as a prop, and its events registered as `onComplete` and `onProgress`.

## Denoising & Upscaling

The `Denoiser` and `Upscaler` components attach an instance the app creates and owns, so it can be kept across remounts without reloading the denoiser weights. The instance's properties can be set as props.

```jsx
import { initUNetFromURL } from 'oidn-webgpu';
import { Upscaler as UpscalerImpl } from '@pmndrs/upscaler';
import { OIDNDenoiser, FSRUpscaler } from 'three-gpu-pathtracer/webgpu';
import { WebGPUPathTracer, Denoiser, Upscaler } from 'three-gpu-pathtracer/r3f';

const denoiser = new OIDNDenoiser( { initUNetFromURL, auxWeightsUrl: /* url of rt_hdr_alb_nrm.tza */ } );
const upscaler = new FSRUpscaler( { Upscaler: UpscalerImpl } );

<WebGPUPathTracer renderScale={ 0.5 }>
	<Denoiser denoiser={ denoiser } />
	<Upscaler upscaler={ upscaler } sharpness={ 0.5 } />
	<Model />
</WebGPUPathTracer>
```

## Scene Changes

Camera changes restart the render automatically. Other scene changes aren't tracked: call the matching update function on the path tracer from `usePathTracer` after making them.

```jsx
import { useEffect } from 'react';
import { usePathTracer } from 'three-gpu-pathtracer/r3f';

function Floor( { color } ) {

	const pathTracer = usePathTracer();
	useEffect( () => {

		pathTracer?.updateMaterials();

	}, [ pathTracer, color ] );

	return <mesh>
		<planeGeometry />
		<meshStandardMaterial color={ color } />
	</mesh>;

}
```

## Rasterized Preview

The scene is rasterized while the path tracer's kernels compile. With `dynamicLowRes` set to `false`, the path traced render fades in over the rasterized scene rather than over a low resolution preview.

# API

See [API.md](./API.md).
