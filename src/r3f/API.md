<!-- This file is generated automatically. Do not edit it directly. -->
# three-gpu-pathtracer/r3f

## Denoiser

Attaches a denoiser to the nearest parent WebGPUPathTracer. Must be a child of WebGPUPathTracer.
All properties on the denoiser instance can be set as props directly. The caller owns the instance
and disposes it.

### Props

```jsx
<Denoiser
	denoiser: OIDNDenoiser
	children?: ReactNode
/>
```

### .denoiser

```jsx
denoiser: OIDNDenoiser
```

The denoiser instance to attach.

### .children

```jsx
children?: ReactNode
```

Children rendered with access to the denoiser context.

## Upscaler

Attaches an upscaler to the nearest parent WebGPUPathTracer. Must be a child of WebGPUPathTracer.
All properties on the upscaler instance can be set as props directly. The caller owns the instance
and disposes it.

### Props

```jsx
<Upscaler
	upscaler: FSRUpscaler
	children?: ReactNode
/>
```

### .upscaler

```jsx
upscaler: FSRUpscaler
```

The upscaler instance to attach.

### .children

```jsx
children?: ReactNode
```

Children rendered with access to the upscaler context.

## WebGPUPathTracer

Wrapper for the WebGPUPathTracer class that renders the fiber scene and camera. The settable
properties of the path tracer instance, such as `maxBounces`, `maxSamples` or `renderScale`, can
be set as props, and its events registered with `onComplete` and `onProgress`. Camera changes
restart the render automatically. Scene changes are not tracked: call the update functions on
the instance from `usePathTracer` after adding, moving, or restyling objects. The scene is
rasterized while the kernels compile, and with `dynamicLowRes` set to false the render fades in
over the rasterized scene.

### Props

```jsx
<WebGPUPathTracer
	enabled?: boolean = true
	renderPriority?: number = 1
	children?: ReactNode
/>
```

### .enabled

```jsx
enabled?: boolean = true
```

If false, the scene is rasterized normally instead.

### .renderPriority

```jsx
renderPriority?: number = 1
```

Priority of the frame callback used to render.

### .children

```jsx
children?: ReactNode
```

Children rendered with access to the path tracer context.

## Functions

### usePathTracer

```js
usePathTracer(): WebGPUPathTracerImpl | null
```

Returns the path tracer of the nearest parent WebGPUPathTracer component, an instance of the
WebGPUPathTracer class from "three-gpu-pathtracer/webgpu", or null if there is none. Use it to
notify the path tracer of scene changes with `setScene`, `updateMaterials`, `updateTransforms`,
`updateLights`, `updateEnvironment`, or `reset`.


