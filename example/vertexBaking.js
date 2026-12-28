import {
	Group,
	Mesh,
	MeshBasicNodeMaterial,
	MeshPhysicalNodeMaterial,
	MeshStandardMaterial,
	NeutralToneMapping,
	PerspectiveCamera,
	PhysicalLightingModel,
	PlaneGeometry,
	RectAreaLight,
	RectAreaLightNode,
	Scene,
	TorusKnotGeometry,
	WebGPURenderer,
} from 'three/webgpu';
import { attribute, materialColor, storage, texture, vec3, vertexIndex } from 'three/tsl';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RectAreaLightTexturesLib } from 'three/examples/jsm/lights/RectAreaLightTexturesLib.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GUI } from 'three/examples/jsm/libs/lil-gui.module.min.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFMaterialsScatterExtension } from './src/GLTFMaterialExtensions.js';
import { LoaderElement } from './src/LoaderElement.js';
import { VertexLightBaker } from 'three-gpu-pathtracer/webgpu';

const POINSETTIA_URL = 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/generated/poinsettia/scene.glb';

const POINSETTIA = 'Poinsettia';
const TORUS_KNOT = 'Torus Knot';

const BOX_SIZE = 3;
const CEILING_INTENSITY = 3;

// makes the plant, which is in meters, fill the box
const PLANT_SCALE = 4;

const params = {
	model: new URLSearchParams( window.location.search ).get( 'model' ) ?? POINSETTIA,
	view: 'baked',
};

// drops the live light's diffuse light, which is already baked, and keeps its highlights
class BakedLightingModel extends PhysicalLightingModel {

	indirect( builder ) {

		builder.context.reflectedLight.directDiffuse.assign( vec3( 0 ) );
		super.indirect( builder );

	}

}

let renderer, baker, camera, scene, viewModel;

init();

async function init() {

	const loader = new LoaderElement();
	loader.attach( document.body );

	renderer = new WebGPURenderer( { antialias: true } );
	renderer.toneMapping = NeutralToneMapping;
	await renderer.init();
	document.body.appendChild( renderer.domElement );

	const model = createBox();
	if ( params.model === TORUS_KNOT ) {

		model.add( createKnot() );

	} else {

		model.add( await loadPoinsettia() );

	}

	baker = new VertexLightBaker( renderer );
	baker.maxSamples = 128;
	baker.maxBounces = 8;
	baker.addEventListener( 'progress', ( { stage, progress, samples } ) => {

		loader.setStage( stage, progress, samples );

	} );

	// adds the "bakedLight" attribute the view's materials read
	await baker.setScene( new Scene().add( model ), model );

	viewModel = createViewModel( model );

	// a live light in place of the glowing ceiling
	RectAreaLightTexturesLib.init();
	RectAreaLightNode.setLTC( RectAreaLightTexturesLib );
	const ceilingLight = new RectAreaLight( 0xffffff, CEILING_INTENSITY, BOX_SIZE, BOX_SIZE );
	ceilingLight.position.y = BOX_SIZE / 2;
	ceilingLight.rotation.x = - Math.PI / 2;

	scene = new Scene();
	scene.add( viewModel, ceilingLight );
	updateView();

	// the box's open side fits in the view with some room around it
	camera = new PerspectiveCamera( 50, 1, 0.1, 100 );
	camera.position.z = 5.3;
	new OrbitControls( camera, renderer.domElement );

	const gui = new GUI();
	gui.add( params, 'model', [ POINSETTIA, TORUS_KNOT ] ).onChange( model => {

		// reload the page with the model
		window.location.search = new URLSearchParams( { model } );

	} );
	gui.add( params, 'view', { 'Baked': 'baked', 'Original': 'original', 'Light Only': 'light' } ).onChange( updateView );

	const bakeFolder = gui.addFolder( 'Bake' );
	bakeFolder.add( baker, 'maxSamples', 1, 1024, 1 );
	bakeFolder.add( baker, 'maxBounces', 1, 20, 1 );
	bakeFolder.add( baker, 'reset' ).name( 'regenerate' );

	loader.setPercentage( 1 );
	loader.setDescription( 'Irradiance baked into a vertex attribute, with no unwrapping.' );

	window.addEventListener( 'resize', onResize );

	onResize();
	animate();

}

// a box of colored walls lit by its ceiling, after three.js' vertex baking example
function createBox() {

	const box = new Group();
	const addWall = ( color, x, y, emissiveIntensity = 0 ) => {

		// enough vertices to hold the light
		const geometry = new PlaneGeometry( BOX_SIZE, BOX_SIZE, 16, 16 ).translate( 0, 0, - BOX_SIZE / 2 );
		const wall = new Mesh( geometry, new MeshStandardMaterial( { color, emissive: 0xffffff, emissiveIntensity } ) );
		wall.rotation.set( x, y, 0 );
		box.add( wall );

	};

	addWall( 0x3fae7a, 0, 0 );
	addWall( 0x9a55d0, 0, Math.PI );
	addWall( 0xd8452f, 0, Math.PI / 2 );
	addWall( 0x2f74d8, 0, - Math.PI / 2 );
	addWall( 0xe0a93a, - Math.PI / 2, 0 );
	addWall( 0x000000, Math.PI / 2, 0, CEILING_INTENSITY );
	return box;

}

function createKnot() {

	return new Mesh( new TorusKnotGeometry( 0.75, 0.18, 256, 20, 3, - 4 ), new MeshStandardMaterial() );

}

// a poinsettia whose leaves have separate triangles for their front and back, standing on the box's floor
async function loadPoinsettia() {

	const gltfLoader = new GLTFLoader();
	gltfLoader.setMeshoptDecoder( MeshoptDecoder );
	gltfLoader.register( parser => new GLTFMaterialsScatterExtension( parser ) );

	const { scene: plant } = await gltfLoader.loadAsync( POINSETTIA_URL );
	plant.scale.setScalar( PLANT_SCALE );
	plant.position.y = - BOX_SIZE / 2;
	return plant;

}

// a copy of the model that shares its geometry, with a material for each view
function createViewModel( model ) {

	const bakedLight = attribute( 'bakedLight', 'vec4' ).rgb;
	const light = new MeshBasicNodeMaterial( { colorNode: bakedLight.div( Math.PI ) } );
	const result = model.clone();
	result.traverse( c => {

		if ( c.isMesh ) {

			// three.js would draw the leaves, which scatter light through them, as clear glass
			const original = c.material.clone();
			original.transmission = 0;

			const baked = new MeshPhysicalNodeMaterial().copy( original );
			baked.lightMapNode = bakedLight;
			baked.setupLightingModel = () => new BakedLightingModel();
			if ( c.material.scatterStrength > 0 ) {

				addLightThroughLeaves( baked, c );

			}

			c.userData.materials = { baked, original, light };

		}

	} );

	return result;

}

// Adds the light baked on the other side of the leaves, which scatters through them. The second half of the geometry's
// vertices are the backs of the first half
function addLightThroughLeaves( material, { geometry, material: { transmission, multiscatterColorMap } } ) {

	const { bakedLight } = geometry.attributes;
	const { count } = bakedLight;
	const otherSide = vertexIndex.add( count / 2 ).mod( count );
	const otherLight = storage( bakedLight, 'vec4', count ).toReadOnly().element( otherSide ).rgb.toVarying();

	material.colorNode = materialColor.mul( 1 - transmission );
	material.emissiveNode = otherLight.mul( texture( multiscatterColorMap ).rgb ).mul( transmission / Math.PI );

}

function updateView() {

	viewModel.traverse( c => {

		if ( c.isMesh ) {

			c.material = c.userData.materials[ params.view ];

		}

	} );

}

function onResize() {

	renderer.setSize( window.innerWidth, window.innerHeight );
	renderer.setPixelRatio( window.devicePixelRatio );

	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();

}

function animate() {

	requestAnimationFrame( animate );

	baker.renderSample();
	renderer.render( scene, camera );

}
