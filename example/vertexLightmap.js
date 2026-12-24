import {
	BoxGeometry,
	Mesh,
	MeshBasicNodeMaterial,
	MeshStandardMaterial,
	NeutralToneMapping,
	PerspectiveCamera,
	Scene,
	TorusKnotGeometry,
	WebGPURenderer,
} from 'three/webgpu';
import { attribute, uniform } from 'three/tsl';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GUI } from 'three/examples/jsm/libs/lil-gui.module.min.js';
import { LoaderElement } from './src/LoaderElement.js';
import { VertexLightmapBaker, VertexLightSmoother } from 'three-gpu-pathtracer/webgpu';

const CEILING_INTENSITY = 3;

// tube, tubular segments, radial segments, p and q of each knot, thin enough for light to get between the strands
const KNOTS = [
	[ 0.3, 128, 32, 1, - 3 ],
	[ 0.26, 180, 28, 2, - 3 ],
	[ 0.2, 224, 20, 2, - 5 ],
	[ 0.23, 160, 24, 1, - 4 ],
	[ 0.2, 220, 22, 3, 2 ],
	[ 0.18, 256, 20, 3, - 4 ],
];

// the box face that lights the room
const CEILING_GROUP = 2;

let renderer, baker, camera, scene, loader;
let bakeScene, knot, room;
let knotIndex = 0;

init();

async function init() {

	loader = new LoaderElement();
	loader.attach( document.body );
	loader.setDescription( 'Irradiance baked into the vertices, written straight into their vertex attribute.' );

	renderer = new WebGPURenderer( { antialias: true } );
	renderer.toneMapping = NeutralToneMapping;
	await renderer.init();
	document.body.appendChild( renderer.domElement );

	// the room, lit by its ceiling, with its faces turned inward so they are baked from inside
	const roomMaterials = [];
	for ( let i = 0; i < 6; i ++ ) {

		roomMaterials.push( i === CEILING_GROUP ?
			new MeshStandardMaterial( { color: 0, emissive: 0xffffff, emissiveIntensity: CEILING_INTENSITY } ) :
			new MeshStandardMaterial( { roughness: 1 } ) );

	}

	// enough vertices to hold the light
	room = new Mesh( flipFaces( new BoxGeometry( 3, 3, 3, 16, 16, 16 ) ), roomMaterials );
	knot = new Mesh( new TorusKnotGeometry(), new MeshStandardMaterial( { roughness: 1 } ) );

	bakeScene = new Scene();
	bakeScene.add( room, knot );

	baker = new VertexLightmapBaker( renderer );
	baker.pathTracer.addEventListener( 'progress', ( { stage, progress, samples } ) => {

		loader.setStage( stage, progress, samples );

	} );

	const smoother = new VertexLightSmoother( renderer );
	baker.addEventListener( 'update', ( { camera } ) => smoother.smooth( camera ) );

	// the view draws the same geometry, unlit, from the baked irradiance
	scene = new Scene();
	scene.add( createViewMesh( room ), createViewMesh( knot ) );

	camera = new PerspectiveCamera( 70, 1, 0.1, 100 );
	camera.position.z = 4.5;

	const controls = new OrbitControls( camera, renderer.domElement );
	controls.minDistance = 1;
	controls.maxDistance = 10;

	const gui = new GUI();
	gui.add( { nextKnot }, 'nextKnot' ).name( 'next knot' );
	gui.add( baker.pathTracer, 'maxSamples', 1, 1024, 1 ).onChange( () => baker.setScene( bakeScene ) );

	nextKnot();
	loader.setPercentage( 1 );

	onResize();
	window.addEventListener( 'resize', onResize );

	animate();

}

// a new knot and room colors, then bakes again
function nextKnot() {

	knot.geometry.dispose();
	knot.geometry = new TorusKnotGeometry( 0.75, ...KNOTS[ knotIndex ] );
	knotIndex = ( knotIndex + 1 ) % KNOTS.length;

	room.material.forEach( ( material, i ) => {

		if ( i !== CEILING_GROUP ) {

			material.color.setHex( Math.random() * 0xffffff );

		}

	} );

	knot.userData.view.geometry = knot.geometry;
	baker.setScene( bakeScene );

}

// an unlit copy of a mesh showing its baked irradiance, the emissive faces as their emission
function createViewMesh( mesh ) {

	const materials = Array.isArray( mesh.material ) ? mesh.material : [ mesh.material ];
	const viewMaterials = materials.map( material => {

		const viewMaterial = new MeshBasicNodeMaterial();
		if ( material.emissiveIntensity > 0 && material.emissive.getHex() !== 0 ) {

			viewMaterial.color.copy( material.emissive ).multiplyScalar( material.emissiveIntensity );

		} else {

			// a lambertian surface reflects its color times the irradiance over PI
			const color = uniform( material.color );
			viewMaterial.colorNode = color.mul( attribute( 'irradiance', 'vec4' ).rgb ).div( Math.PI );

		}

		return viewMaterial;

	} );

	const view = new Mesh( mesh.geometry, Array.isArray( mesh.material ) ? viewMaterials : viewMaterials[ 0 ] );
	mesh.userData.view = view;
	return view;

}

// turns the faces of a geometry the other way
function flipFaces( geometry ) {

	const { index } = geometry;
	for ( let i = 0; i < index.count; i += 3 ) {

		const b = index.getX( i + 1 );
		index.setX( i + 1, index.getX( i + 2 ) );
		index.setX( i + 2, b );

	}

	const { normal } = geometry.attributes;
	for ( let i = 0; i < normal.array.length; i ++ ) {

		normal.array[ i ] *= - 1;

	}

	return geometry;

}

function onResize() {

	renderer.setSize( window.innerWidth, window.innerHeight );
	renderer.setPixelRatio( window.devicePixelRatio );

	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();

}

function animate() {

	requestAnimationFrame( animate );

	baker.update();
	renderer.render( scene, camera );

}
