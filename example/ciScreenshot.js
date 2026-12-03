import { Scene, WebGPURenderer, PerspectiveCamera, Mesh, SphereGeometry, PlaneGeometry, MeshPhysicalMaterial, AgXToneMapping } from 'three/webgpu';
import { GradientEquirectTexture } from 'three-gpu-pathtracer';
import { WebGPUPathTracer } from 'three-gpu-pathtracer/webgpu';

// A small path traced scene for checking whether CI can render with WebGPU. Renders "samples" per pixel, with the
// megakernel when "megakernel" is 1, and reports the adapter, the backend used and the render time in "window.result"
const query = new URLSearchParams( location.search );
const SIZE = 256;

const result = { adapter: null, backend: null, samples: 0, renderTime: 0, error: null };
window.result = null;

try {

	const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
	if ( adapter ) {

		const { vendor, architecture, device, description } = adapter.info;
		result.adapter = { vendor, architecture, device, description };

	}

	const renderer = new WebGPURenderer();
	renderer.toneMapping = AgXToneMapping;
	renderer.setPixelRatio( 1 );
	renderer.setSize( SIZE, SIZE );
	document.body.appendChild( renderer.domElement );
	await renderer.init();
	result.backend = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL';

	const environment = new GradientEquirectTexture();
	environment.topColor.set( 0xffffff );
	environment.bottomColor.set( 0x404040 );
	environment.update();

	const scene = new Scene();
	scene.environment = environment;
	scene.background = environment;

	const floor = new Mesh( new PlaneGeometry( 20, 20 ), new MeshPhysicalMaterial( { color: 0xb0b0b0, roughness: 0.9 } ) );
	floor.rotation.x = - Math.PI / 2;
	const sphere = new Mesh( new SphereGeometry( 0.6, 48, 24 ), new MeshPhysicalMaterial( { color: 0xd04a3a, roughness: 0.3 } ) );
	sphere.position.y = 0.6;
	scene.add( floor, sphere );

	const camera = new PerspectiveCamera( 45, 1, 0.1, 100 );
	camera.position.set( 0, 1.4, 3 );
	camera.lookAt( 0, 0.5, 0 );

	const pathTracer = new WebGPUPathTracer( renderer );
	pathTracer.useMegakernel( query.get( 'megakernel' ) === '1' );
	pathTracer.maxSamples = Number( query.get( 'samples' ) ?? 32 );
	pathTracer.minSamples = 0;
	pathTracer.renderDelay = 0;
	pathTracer.fadeDuration = 0;
	pathTracer.dynamicLowRes = false;

	const start = performance.now();
	await pathTracer.setScene( scene, camera );

	let complete = false;
	pathTracer.addEventListener( 'complete', () => complete = true );
	while ( ! complete ) {

		pathTracer.renderSample();
		await new Promise( requestAnimationFrame );

	}

	pathTracer.renderSample();
	result.samples = ( await pathTracer.getSampleCountsAsync() ).min;
	result.renderTime = Math.round( performance.now() - start );

} catch ( error ) {

	result.error = error.message;

}

window.result = result;
