import {
	ACESFilmicToneMapping,
	BoxGeometry,
	CylinderGeometry,
	Matrix4,
	Mesh,
	MeshStandardMaterial,
	PerspectiveCamera,
	Quaternion,
	Scene,
	SphereGeometry,
	Vector3,
	WebGPURenderer,
} from 'three/webgpu';
import { GradientEquirectTexture } from 'three-gpu-pathtracer';
import { WebGPUPathTracer } from 'three-gpu-pathtracer/webgpu';
import { GenerateMeshBVHWorker } from 'three-mesh-bvh/worker';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GUI } from 'three/addons/libs/lil-gui.module.min.js';

// radians the propeller turns and meters the ball travels per unit of time
const PROPELLER_SPEED = Math.PI;
const BALL_SPEED = 1.2;

const PROPELLER_CENTER = new Vector3( 0, 1.4, 0 );
const PROPELLER_AXIS = new Vector3( 0, 0, 1 );
const BLADE_COUNT = 3;

const params = {
	motionBlur: true,
	time: 0.5,
	shutter: 0.25,
};

const _quaternion = new Quaternion();
const _position = new Vector3();
const _scale = new Vector3( 1, 1, 1 );
const _matrix = new Matrix4();

// the animated objects, each with a function writing its world matrix at a given time
const animations = new Map();

// scene
const scene = new Scene();

const environment = new GradientEquirectTexture();
environment.topColor.set( 0xffffff );
environment.bottomColor.set( 0x888888 );
environment.update();
scene.environment = environment;
scene.background = environment;

const floor = new Mesh(
	new BoxGeometry( 30, 0.1, 30 ),
	new MeshStandardMaterial( { color: 0xeeeeee, roughness: 0.8 } ),
);
floor.position.y = - 0.05;
scene.add( floor );

const hub = new Mesh(
	new CylinderGeometry( 0.12, 0.12, 0.15, 32 ).rotateX( Math.PI / 2 ),
	new MeshStandardMaterial( { color: 0x333333, roughness: 0.4, metalness: 1 } ),
);
hub.position.copy( PROPELLER_CENTER );
scene.add( hub );

// each blade is its own mesh with its origin on the propeller's axis, so it turns about its origin
const bladeGeometry = new BoxGeometry( 0.16, 0.9, 0.03 ).translate( 0, 0.55, 0 );
const bladeMaterial = new MeshStandardMaterial( { color: 0xe91e63, roughness: 0.35 } );
for ( let i = 0; i < BLADE_COUNT; i ++ ) {

	const blade = new Mesh( bladeGeometry, bladeMaterial );
	const bladeAngle = i * 2 * Math.PI / BLADE_COUNT;
	animations.set( blade, ( time, target ) => {

		_quaternion.setFromAxisAngle( PROPELLER_AXIS, bladeAngle + time * PROPELLER_SPEED );
		return target.compose( PROPELLER_CENTER, _quaternion, _scale );

	} );
	scene.add( blade );

}

const ball = new Mesh(
	new SphereGeometry( 0.3, 64, 32 ),
	new MeshStandardMaterial( { color: 0x2196f3, roughness: 0.2, metalness: 0.5 } ),
);
animations.set( ball, ( time, target ) => {

	_position.set( - 2 + time * BALL_SPEED, 0.3, 1.2 );
	_quaternion.identity();
	return target.compose( _position, _quaternion, _scale );

} );
scene.add( ball );

// camera
const camera = new PerspectiveCamera( 45, window.innerWidth / window.innerHeight, 0.1, 100 );
camera.position.set( 0, 1.5, 6 );

// renderer
const renderer = new WebGPURenderer( { antialias: true, trackTimestamp: true } );
renderer.init();
renderer.toneMapping = ACESFilmicToneMapping;
document.body.appendChild( renderer.domElement );

// path tracer. The scene is posed at the shutter's start and the path tracer asks for the matrices at its end. The
// objects are children of the scene, so their local matrices are their world matrices
const pathTracer = new WebGPUPathTracer( renderer );
pathTracer.setBVHWorker( GenerateMeshBVHWorker );
pathTracer.getMatrixAtTime = ( object, instanceId, time, target ) => {

	const getMatrix = animations.get( object );
	if ( ! params.motionBlur || ! getMatrix ) {

		return false;

	}

	getMatrix( time, target );
	return true;

};

updateTime();
pathTracer.setScene( scene, camera ).then( () => renderer.setAnimationLoop( animate ) );

// controls
const controls = new OrbitControls( camera, renderer.domElement );
controls.target.set( 0, 1, 0 );
controls.addEventListener( 'change', () => pathTracer.updateCamera() );
controls.update();

// gui
const gui = new GUI();
gui.add( params, 'motionBlur' ).onChange( updateMotion );
gui.add( params, 'time', 0, 3, 0.01 ).onChange( updateMotion );
gui.add( params, 'shutter', 0, 1, 0.01 ).onChange( updateMotion );

onResize();
window.addEventListener( 'resize', onResize );

function animate() {

	// render one path traced sample
	pathTracer.renderSample();

}

// poses the scene at the shutter's start and sets the shutter's time span
function updateTime() {

	pathTracer.startTime = params.time;
	pathTracer.endTime = params.time + params.shutter;

	animations.forEach( ( getMatrix, object ) => {

		getMatrix( params.time, _matrix );
		_matrix.decompose( object.position, object.quaternion, object.scale );

	} );

}

function updateMotion() {

	updateTime();
	pathTracer.updateTransforms();

}

function onResize() {

	// update rendering resolution
	renderer.setSize( window.innerWidth, window.innerHeight );
	renderer.setPixelRatio( window.devicePixelRatio );

	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();

	pathTracer.updateCamera();

}
