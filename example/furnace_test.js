import { Scene, SphereGeometry, MeshPhysicalMaterial, Mesh, PerspectiveCamera, WebGPURenderer, Color, Vector3 } from 'three/webgpu';
import { GradientEquirectTexture } from 'three-gpu-pathtracer';
import { WebGPUPathTracer, OIDNDenoiser, RANDOM_SOBOL } from 'three-gpu-pathtracer/webgpu';
import { GenerateMeshBVHWorker } from 'three-mesh-bvh/worker';
import { loadDenoiser } from 'oidn-webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import GUI from 'three/examples/jsm/libs/lil-gui.module.min.js';
import { LoaderElement } from './src/LoaderElement.js';

// material properties that can be assigned to a grid axis
const AXIS_PROPERTIES = [
	'metalness', 'roughness', 'diffuse roughness',
	'specular intensity', 'specular color',
	'iridescence', 'clearcoat',
	'thin wall transmission', 'volume transmission',
	'thin wall scatter', 'thin wall scatter anisotropy',
	'subsurface', 'opacity', 'none',
];

// every bounce limit, high enough that paths bouncing inside the spheres aren't cut short, which would darken them
const BOUNCES = 64;

// the anisotropy closest to scattering only forward or back, within "KHR_materials_scatter"'s open range
const FORWARD_SCATTER_ANISOTROPY = 0.999;

const _labelPosition = /* @__PURE__ */ new Vector3();
const _labelDirection = /* @__PURE__ */ new Vector3();

const options = {
	enable: true,
	maxSamples: 16,
	renderScale: 1,
	useMegakernel: false,
	whiteBackground: false,
	xAxis: 'roughness',
	yAxis: 'metalness',
};

// renderers
const renderer = new WebGPURenderer( { antialias: true } );
renderer.init();

const pathTracer = new WebGPUPathTracer( renderer );
pathTracer.setBVHWorker( GenerateMeshBVHWorker );
pathTracer.setRandom( RANDOM_SOBOL );
pathTracer.useMegakernel( options.useMegakernel );
pathTracer.renderScale = options.renderScale;
pathTracer.maxSamples = options.maxSamples;
applyBounceLimits();

// the library ships neither "oidn-webgpu" nor the network weights, so the app provides both
const denoiser = new OIDNDenoiser( {
	loadDenoiser,
	auxWeightsUrl: new URL( './src/denoise/rt_hdr_alb_nrm.tza', import.meta.url ).toString(),
} );
pathTracer.setDenoiser( denoiser );

document.body.appendChild( renderer.domElement );
renderer.setSize( innerWidth, innerHeight );
renderer.setPixelRatio( devicePixelRatio );

// init scene
const scene = new Scene();

// build an 11x11 grid of spheres: the property assigned to each axis increases
// from 0 to 1 across the grid ( x: left to right, y: top to bottom )
const sphereGeom = new SphereGeometry( 0.4, 100, 50 );
let spheres = [];

const texture = new GradientEquirectTexture();
texture.topColor.set( 0xcccccc );
texture.bottomColor.set( 0xcccccc );
texture.update();

scene.environment = texture;

const camera = new PerspectiveCamera( 40, 1, 1, 100 );
camera.position.set( 0, 0, 18 );

const controls = new OrbitControls( camera, renderer.domElement );
controls.addEventListener( 'change', () => {

	pathTracer.updateCamera();

} );

const loader = new LoaderElement();
loader.attach( document.body );
loader.setPercentage( 1 );

pathTracer.addEventListener( 'progress', ( { stage, progress, samples } ) => {

	loader.setStage( stage, progress, samples );

} );

const gui = new GUI();
const ptFolder = gui.addFolder( 'Path Tracer' );
ptFolder.add( options, 'enable' );
ptFolder.add( options, 'maxSamples', 1, 100, 1 ).onChange( v => {

	pathTracer.maxSamples = v;

} );
ptFolder.add( options, 'renderScale', 0.1, 1 ).onChange( v => {

	pathTracer.renderScale = v;

} );
gui.add( options, 'useMegakernel' ).onChange( () => {

	// switching makes a new backend, so its bounce limits are set again
	pathTracer.useMegakernel( options.useMegakernel );
	applyBounceLimits();
	pathTracer.setScene( scene, camera );

} );
gui.add( options, 'whiteBackground' ).onChange( updateBackground );
gui.add( options, 'xAxis', AXIS_PROPERTIES ).onChange( rebuild );
gui.add( options, 'yAxis', AXIS_PROPERTIES ).onChange( rebuild );

// axis labels over the grid: where both properties are 0, and which way each grows to 1
const labels = document.createElement( 'div' );
labels.style.cssText = 'position: absolute; inset: 0; pointer-events: none; font: 14px sans-serif; color: rgba( 0, 0, 0, 0.35 );';
document.body.appendChild( labels );

const originLabel = createLabel();
const xLabel = createLabel();
const yLabel = createLabel();

function rebuild() {

	buildGrid();
	pathTracer.setScene( scene, camera );

}

function applyBounceLimits() {

	pathTracer.maxBounces = BOUNCES;
	pathTracer.maxDiffuseBounces = BOUNCES;
	pathTracer.maxGlossyBounces = BOUNCES;
	pathTracer.maxTransmissiveBounces = BOUNCES;

}

function createLabel() {

	const label = document.createElement( 'div' );
	label.style.cssText = 'position: absolute; white-space: nowrap;';
	labels.appendChild( label );
	return label;

}

// places a label at a point in the grid's plane, turned to run along the grid direction "dx", "dy" on screen
function placeLabel( label, x, y, dx, dy ) {

	_labelPosition.set( x, y, 0 ).project( camera );
	_labelDirection.set( x + dx, y + dy, 0 ).project( camera );

	const left = ( _labelPosition.x + 1 ) * 0.5 * window.innerWidth;
	const top = ( 1 - _labelPosition.y ) * 0.5 * window.innerHeight;
	const angle = Math.atan2(
		( _labelPosition.y - _labelDirection.y ) * window.innerHeight,
		( _labelDirection.x - _labelPosition.x ) * window.innerWidth,
	);

	label.style.left = `${ left }px`;
	label.style.top = `${ top }px`;
	label.style.transform = `translate( -50%, -50% ) rotate( ${ angle }rad )`;

}

// the grid's top left corner, where both properties are 0, and its top and left edges, along which they grow
function updateLabels() {

	const xCount = options.xAxis === 'none' ? 1 : 11;
	const yCount = options.yAxis === 'none' ? 1 : 11;
	const left = - xCount / 2;
	const top = yCount / 2;

	originLabel.textContent = '0';
	xLabel.textContent = options.xAxis;
	yLabel.textContent = options.yAxis;
	xLabel.style.display = options.xAxis === 'none' ? 'none' : '';
	yLabel.style.display = options.yAxis === 'none' ? 'none' : '';

	// the x label runs left to right along the top edge, the y label top to bottom along the left edge
	placeLabel( originLabel, left - 0.15, top + 0.15, 1, 0 );
	placeLabel( xLabel, 0, top + 0.35, 1, 0 );
	placeLabel( yLabel, left - 0.35, 0, 0, - 1 );

}

// the first build generates the shared sphere's bvh in the worker
buildGrid();
pathTracer.setScene( scene, camera ).then( () => renderer.setAnimationLoop( animate ) );
updateBackground();
onResize();
window.addEventListener( 'resize', onResize );

function animate() {

	updateLabels();

	if ( options.enable ) {

		if ( ! pathTracer.dynamicLowRes && pathTracer.fadeState !== 1 ) {

			renderer.render( scene, camera );

		}

		pathTracer.renderSample();

	} else {

		renderer.render( scene, camera );

	}

}

function onResize() {

	const w = window.innerWidth;
	const h = window.innerHeight;

	renderer.setSize( w, h );
	renderer.setPixelRatio( window.devicePixelRatio );

	const aspect = w / h;
	camera.aspect = aspect;
	camera.updateProjectionMatrix();
	pathTracer.updateCamera();

}

function updateBackground() {

	scene.background = new Color( options.whiteBackground ? 'white' : '#ccc' );
	pathTracer.updateEnvironment();

}

function buildGrid() {

	spheres.forEach( mesh => {

		scene.remove( mesh );
		mesh.material.dispose();

	} );
	spheres = [];

	const xCount = options.xAxis === 'none' ? 1 : 11;
	const yCount = options.yAxis === 'none' ? 1 : 11;
	for ( let x = 0; x < xCount; x ++ ) {

		for ( let y = 0; y < yCount; y ++ ) {

			const material = new MeshPhysicalMaterial( {
				color: 0xffffff,
				roughness: 0.5,
				clearcoat: 0.0,
				clearcoatRoughness: 1.0,
				iridescence: 0.0,
				metalness: 0.0,
				transmission: 0.0,
			} );


			setField( material, options.xAxis, x / ( xCount - 1 ) );
			setField( material, options.yAxis, y / ( yCount - 1 ) );

			const mesh = new Mesh( sphereGeom, material );
			mesh.position.x = x - ( xCount / 2 ) + 0.5;
			mesh.position.y = ( yCount / 2 ) - y - 0.5;
			scene.add( mesh );
			spheres.push( mesh );


		}

	}

	function setField( material, field, val ) {

		if ( field === 'metalness' ) {

			material.metalness = val;

		} else if ( field === 'roughness' ) {

			material.roughness = val;

		} else if ( field === 'diffuse roughness' ) {

			material.diffuseRoughness = val;

		} else if ( field === 'specular intensity' ) {

			material.specularIntensity = val;

		} else if ( field === 'specular color' ) {

			material.specularColor.setRGB( val, val, val );

		} else if ( field === 'iridescence' ) {

			material.iridescence = val;

		} else if ( field === 'clearcoat' ) {

			material.clearcoat = 1.0;
			material.clearcoatRoughness = val;

		} else if ( field === 'thin wall transmission' ) {

			material.transmission = val;

		} else if ( field === 'volume transmission' ) {

			// any non zero thickness marks the material as a solid volume in the path tracer
			material.transmission = val;
			material.thickness = 1.0;

		} else if ( field === 'thin wall scatter' ) {

			// the share of the transmission that scatters diffusely, forward through the surface unless the other axis
			// sets the anisotropy
			material.transmission = 1.0;
			material.scatterStrength = val;
			if ( material.scatterAnisotropy === undefined ) {

				material.scatterAnisotropy = FORWARD_SCATTER_ANISOTROPY;

			}

		} else if ( field === 'thin wall scatter anisotropy' ) {

			// fully scattering transmission, from back scattering only to forward scattering only
			material.transmission = 1.0;
			material.scatterAnisotropy = ( val * 2.0 - 1.0 ) * FORWARD_SCATTER_ANISOTROPY;
			if ( material.scatterStrength === undefined ) {

				material.scatterStrength = 1.0;

			}

		} else if ( field === 'subsurface' ) {

			// a scattering volume, varying the scatter strength
			material.transmission = 1.0;
			material.thickness = 1.0;
			material.attenuationColor.setRGB( 0.5, 0.5, 0.5 );
			material.attenuationDistance = 0.5;
			material.scatterStrength = val;

		} else if ( field === 'opacity' ) {

			material.transparent = true;
			material.opacity = val;

		}

	}

}
