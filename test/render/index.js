import { Scene, SphereGeometry, BoxGeometry, MeshPhysicalMaterial, MeshStandardMaterial, Mesh, PerspectiveCamera, WebGPURenderer } from 'three/webgpu';
import { GradientEquirectTexture } from 'three-gpu-pathtracer';
import { WebGPUPathTracer } from 'three-gpu-pathtracer/webgpu';

// A small scene rendered by "scripts/render-test.js": a diffuse sphere and a glass sphere on a floor.
// "?megakernel" renders with the megakernel rather than the wavefront
const SIZE = 64;
const MAX_SAMPLES = 4;

window.renderTest = { done: false };
init();

async function init() {

	const renderer = new WebGPURenderer();
	await renderer.init();
	renderer.setSize( SIZE, SIZE );
	renderer.setPixelRatio( 1 );
	document.body.appendChild( renderer.domElement );

	const pathTracer = new WebGPUPathTracer( renderer );
	pathTracer.useMegakernel( new URLSearchParams( location.search ).has( 'megakernel' ) );
	pathTracer.maxSamples = MAX_SAMPLES;
	pathTracer.addEventListener( 'progress', ( { stage } ) => {

		window.renderTest.stage = stage;

	} );

	const environment = new GradientEquirectTexture();
	environment.topColor.set( 0xffffff );
	environment.bottomColor.set( 0x666666 );
	environment.update();

	const scene = new Scene();
	scene.environment = environment;
	scene.background = environment;

	const floor = new Mesh( new BoxGeometry( 4, 0.1, 4 ), new MeshStandardMaterial( { color: 0x888888 } ) );
	floor.position.y = - 0.55;
	scene.add( floor );

	const diffuse = new Mesh( new SphereGeometry( 0.5, 32, 16 ), new MeshStandardMaterial( { color: 0xff4444 } ) );
	diffuse.position.x = - 0.6;
	scene.add( diffuse );

	const glass = new Mesh( new SphereGeometry( 0.5, 32, 16 ), new MeshPhysicalMaterial( { transmission: 1, roughness: 0, ior: 1.5, thickness: 1 } ) );
	glass.position.x = 0.6;
	scene.add( glass );

	const camera = new PerspectiveCamera( 50, 1, 0.1, 100 );
	camera.position.set( 0, 0.5, 3 );
	camera.lookAt( 0, 0, 0 );

	await pathTracer.setScene( scene, camera );

	pathTracer.addEventListener( 'complete', () => {

		window.renderTest.done = true;

	} );

	renderer.setAnimationLoop( () => {

		if ( ! window.renderTest.done ) {

			pathTracer.renderSample();

		}

	} );

}
