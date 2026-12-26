import {
	ACESFilmicToneMapping,
	Box3,
	BoxGeometry,
	CircleGeometry,
	Color,
	CylinderGeometry,
	DoubleSide,
	Group,
	HalfFloatType,
	HemisphereLight,
	MathUtils,
	Mesh,
	MeshBasicMaterial,
	MeshBasicNodeMaterial,
	MeshStandardMaterial,
	PerspectiveCamera,
	PlaneGeometry,
	QuadMesh,
	RenderTarget,
	Scene,
	Sphere,
	SphereGeometry,
	Texture,
	Vector3,
	WebGPURenderer,
} from 'three/webgpu';
import { texture, uv } from 'three/tsl';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GutterFillGenerator } from 'three/examples/jsm/utils/GutterFillGenerator.js';
import { SeamStitchGenerator } from 'three/examples/jsm/utils/SeamStitchGenerator.js';
import { GUI } from 'three/examples/jsm/libs/lil-gui.module.min.js';
import { LoaderElement } from './src/LoaderElement.js';
import { SkyTexture } from './src/SkyTexture.js';
import { UVUnwrapper } from './src/libs/UVUnwrapper.js';
import { LightmapStandardMaterial } from './src/materials/LightmapStandardMaterial.js';
import {
	WebGPUPathTracer,
	OIDNDenoiser,
	AOMapCamera,
	AOMapShadingModel,
	LightmapCamera,
	GLTFShadingModel,
} from 'three-gpu-pathtracer/webgpu';
import { loadDenoiser } from 'oidn-webgpu';

const KITCHEN_URL = 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/kitchen-room/kitchen-room.glb';
const HELMET_URL = 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Models/master/2.0/FlightHelmet/glTF/FlightHelmet.gltf';
const WEIGHTS_AUX_URL = new URL( './src/denoise/rt_hdr_alb_nrm.tza', import.meta.url ).toString();
const WEIGHTS_COLOR_URL = new URL( './src/denoise/rt_hdr.tza', import.meta.url ).toString();

const MODELS = {
	'Kitchen': {
		load: loadKitchen,

		// the sky only lights the room through a window
		environmentIntensity: 5,
		sunElevation: 0,
		useInputUVs: true,
		credits: 'Kitchen model by "leha_pu" on Sketchfab, CC-BY-4.0',
	},
	'Flight Helmet': {
		load: loadHelmet,
		environmentIntensity: 0.35,
		sunElevation: 40,
		reflectSky: true,
		useInputUVs: true,
		credits: 'glTF Sample Model.',
	},
	'Shapes': {
		load: createShapes,
		environmentIntensity: 0.35,
		sunElevation: 40,
		useInputUVs: false,
		credits: '',
	},
};

const DESCRIPTIONS = {
	'lightmap': 'Irradiance baked into a uv atlas and applied as a lightmap.',
	'ao map': 'Ambient occlusion baked into a uv atlas and applied as an ao map.',
};

const MAP_SIZE = 1024;
const MAX_SAMPLES = 16;

// the angular radius of the sky's sun disc in degrees
const SUN_DISC_RADIUS = 0.53;

const modelName = new URLSearchParams( window.location.search ).get( 'model' ) ?? 'Kitchen';
const { load, environmentIntensity, sunElevation, reflectSky, useInputUVs, credits } = MODELS[ modelName ];

const params = {
	model: modelName,
	map: 'lightmap',
	view: 'pbr',
	// TODO: start the kitchen in daylight once a radiance cache makes the sunlit bake converge faster
	sunElevation: sunElevation,
	ceilingLight: true,
	cabinetLights: true,

	// occluders further than the radius, in world units, don't count toward the ao
	aoRadius: 0.5,
	aoFalloff: true,
	aoIntensity: 1,
	resolution: MAP_SIZE,
	denoise: true,
	regenerate: () => pathTracer.reset(),
};

let renderer, pathTracer, camera, scene, loader;
let gutterFill, seamStitch, stitchedMap, finishedMap, mapNode, textureQuad;
let filledColor, filledAlbedo, filledNormal;
let mapMaterial, bakeScene, bakeModes, mapSettings;

const pbrMeshes = [];
const roomLights = [];

// the sky lighting the model, for the sun's elevation
const sky = new SkyTexture();

// lights the view for the ao map to darken
const ambientLight = new HemisphereLight( 0xffffff, 0x888888, 3 );

// the map as it bakes, faded in over the low res preview
const bakeTarget = new RenderTarget( 1, 1, { type: HalfFloatType, depthBuffer: false } );

init();

async function init() {

	loader = new LoaderElement();
	loader.attach( document.body );

	// the denoiser keeps the whole image in one buffer, past the default size limit at 4096
	const adapter = await navigator.gpu.requestAdapter();
	const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
	const requiredLimits = { maxStorageBufferBindingSize, maxBufferSize };
	renderer = new WebGPURenderer( { antialias: true, requiredLimits } );
	renderer.toneMapping = ACESFilmicToneMapping;
	await renderer.init();
	document.body.appendChild( renderer.domElement );

	updateSky();

	const { model, bounds } = await load();
	const { center, radius } = bounds.getBoundingSphere( new Sphere() );
	model.updateMatrixWorld( true );

	// unwrap the meshes into one atlas
	const unwrapper = new UVUnwrapper();
	unwrapper.resolution = MAP_SIZE;
	unwrapper.useInputUVs = useInputUVs;
	await unwrapper.generate( model );

	// the view: a copy of the model with its own materials, lit by the lightmap, using the ao map, or shaded by the
	// map alone
	mapMaterial = new MeshBasicMaterial();
	const pbrModel = model.clone();
	pbrModel.traverse( c => {

		if ( c.isMesh ) {

			pbrMeshes.push( {
				mesh: c,
				lightmapMaterial: new LightmapStandardMaterial().copy( c.material ),
				aoMaterial: c.material.clone(),
				originalMaterial: c.material,
			} );

		}

	} );

	// TODO: reflections need a probe captured inside the kitchen, and specular occlusion
	scene = new Scene();
	scene.environmentIntensity = environmentIntensity;
	scene.add( pbrModel, ambientLight );

	// the bake scene, its background set by the map being baked
	bakeScene = new Scene();
	bakeScene.environmentIntensity = environmentIntensity;
	bakeScene.add( model );

	// the emissive light panels only light the bake, and the view has unlit copies
	for ( const light of roomLights ) {

		const panel = new Mesh( light.geometry, new MeshBasicMaterial( { color: light.material.emissive } ) );
		panel.position.copy( light.position );
		panel.rotation.copy( light.rotation );
		scene.add( panel );
		bakeScene.add( light );
		light.userData.panel = panel;
		light.userData.intensity = light.material.emissiveIntensity;

	}

	pathTracer = new WebGPUPathTracer( renderer );
	pathTracer.synchronizeRenderSize = false;
	pathTracer.renderToCanvas = false;
	pathTracer.maxSamples = MAX_SAMPLES;
	pathTracer.minSamples = 0;
	pathTracer.fadeDuration = 0;

	pathTracer.addEventListener( 'progress', ( { stage, progress, samples } ) => {

		loader.setStage( stage, progress, samples );

	} );

	// the gutter fill and seam stitch read the charts' coverage from the map's alpha
	gutterFill = new GutterFillGenerator( renderer );
	seamStitch = new SeamStitchGenerator( renderer );
	seamStitch.setGeometry( model );

	// what each map bakes with. The gutters get filled before the denoise so chart edges don't blur into empty texels
	// TODO: try a port of three.js' LightMapDenoiser ( mrdoob/three.js#35302 ) through "setDenoiser"
	bakeModes = {

		// the texel's white lambertian gathers the light arriving there, its irradiance. Paths carry PI times
		// the throughput of a render, so the display tuned clamps would cut the bounced light
		'lightmap': {
			camera: new LightmapCamera( model ),
			shadingModel: new GLTFShadingModel(),
			background: sky.texture,
			environment: sky.texture,
			clamp: 0,
			denoiser: new OIDNDenoiser( {
				loadDenoiser,
				auxWeightsUrl: WEIGHTS_AUX_URL,
				onBeforeDenoise: ( color, albedo, normal ) => {

					filledColor = gutterFill.generate( color, filledColor );
					filledAlbedo = gutterFill.generate( albedo, filledAlbedo );
					filledNormal = gutterFill.generate( normal, filledNormal );
					return {
						color: filledColor.texture,
						albedo: filledAlbedo.texture,
						normal: filledNormal.texture,
					};

				},
			} ),
		},

		// a ray that escapes reads white. The rays leave the texel, so the albedo and normal guides would show the occluders
		'ao map': {
			camera: new AOMapCamera( model ),
			shadingModel: new AOMapShadingModel( { radius: params.aoRadius, falloff: params.aoFalloff } ),
			background: new Color( 0xffffff ),
			environment: null,
			clamp: pathTracer.clampDirect,
			denoiser: new OIDNDenoiser( {
				loadDenoiser,
				colorWeightsUrl: WEIGHTS_COLOR_URL,
				useAuxiliaryBuffers: false,
				onBeforeDenoise: color => {

					filledColor = gutterFill.generate( color, filledColor );
					return { color: filledColor.texture };

				},
			} ),
		},

	};

	// shows the stitched map once the bake, and its denoise if it's on, finish
	pathTracer.addEventListener( 'complete', () => {

		pathTracer.renderTo( bakeTarget );
		const map = params.denoise ? bakeModes[ params.map ].denoiser.texture : bakeTarget.texture;
		stitchedMap = seamStitch.generate( map, stitchedMap );
		finishedMap = gutterFill.generate( stitchedMap.texture, finishedMap );
		setMap( finishedMap.texture );

	} );

	pathTracer.setSize( params.resolution, params.resolution );

	camera = new PerspectiveCamera( 50, 1, 0.01, 100 );
	camera.position.set( center.x + radius * 0.9, center.y + radius * 0.6, center.z + radius * 2.6 );

	const controls = new OrbitControls( camera, renderer.domElement );
	controls.target.set( center.x, center.y + radius * 0.1, center.z );
	controls.update();

	// the texture view: the map drawn to a square in the middle of the screen
	mapNode = texture( new Texture(), uv() );
	textureQuad = new QuadMesh( new MeshBasicNodeMaterial( { colorNode: mapNode } ) );

	const gui = new GUI();
	gui.add( params, 'model', Object.keys( MODELS ) ).onChange( model => {

		// reload the page with the model
		window.location.search = new URLSearchParams( { model } );

	} );

	gui.add( params, 'map', { 'Lightmap': 'lightmap', 'AO Map': 'ao map' } ).onChange( onMapChange );
	gui.add( params, 'view', {
		'With Map': 'pbr',
		'Original': 'original',
		'Map Only': 'map',
		'Atlas': 'texture',
	} ).onChange( updateViewMaterials );

	const bakeFolder = gui.addFolder( 'Bake' );
	bakeFolder.add( params, 'resolution', [ 128, 256, 512, 1024, 2048, 4096 ] ).onChange( size => pathTracer.setSize( size, size ) );
	bakeFolder.add( pathTracer, 'maxSamples', 1, 100, 1 );
	const maxBounces = bakeFolder.add( pathTracer, 'maxBounces', 1, 20, 1 );
	bakeFolder.add( params, 'denoise' ).onChange( () => {

		updateDenoiser();
		pathTracer.reset();

	} );
	bakeFolder.add( params, 'regenerate' );

	const lightingFolder = gui.addFolder( 'Lighting' );
	lightingFolder.add( params, 'sunElevation', 0, 90 ).onChange( onSunElevationChange );
	if ( roomLights.length > 0 ) {

		lightingFolder.add( params, 'ceilingLight' ).onChange( updateRoomLights );
		lightingFolder.add( params, 'cabinetLights' ).onChange( updateRoomLights );

	}

	const aoFolder = gui.addFolder( 'Ambient Occlusion' );
	aoFolder.add( params, 'aoRadius', 0.05, 2 ).name( 'radius' ).onChange( updateAO );
	aoFolder.add( params, 'aoFalloff' ).name( 'falloff' ).onChange( updateAO );
	aoFolder.add( params, 'aoIntensity', 0, 1 ).name( 'intensity' ).onChange( updateViewMaterials );

	// the settings that only affect one of the maps
	mapSettings = {
		'lightmap': [ maxBounces, lightingFolder ],
		'ao map': [ aoFolder ],
	};

	onMapChange();

	loader.setPercentage( 1 );
	loader.setCredits( credits );

	window.addEventListener( 'resize', onResize );

	onResize();
	animate();

}

async function loadKitchen() {

	const { scene: model } = await new GLTFLoader().loadAsync( KITCHEN_URL );
	const bounds = new Box3().setFromObject( model );

	// bake every surface double sided so rays can't pass through the back of one, except the room's walls and window
	// frame, which stay one sided so the views see in
	model.traverse( c => {

		if ( c.isMesh && c.name !== 'Room' && c.name !== 'WindowFrame' ) {

			c.material.side = DoubleSide;

		}

	} );

	// each light is named by the param that turns it on
	const ceilingLight = createCeilingLight( bounds );
	ceilingLight.userData.toggle = 'ceilingLight';
	const cabinetLights = createCabinetLights( bounds );
	cabinetLights.forEach( light => light.userData.toggle = 'cabinetLights' );
	roomLights.push( ceilingLight, ...cabinetLights );
	return { model, bounds };

}

async function loadHelmet() {

	const { scene: model } = await new GLTFLoader().loadAsync( HELMET_URL );
	const bounds = new Box3().setFromObject( model );
	const center = bounds.getCenter( new Vector3() );

	const floor = new Mesh( new CircleGeometry( 0.75, 100 ), new MeshStandardMaterial( { color: 0x999999, roughness: 0.8 } ) );
	floor.rotation.x = - Math.PI / 2;
	floor.position.set( center.x, bounds.min.y, center.z );
	model.add( floor );
	return { model, bounds };

}

// shapes that sit exactly on a floor, and a smooth sphere of few triangles
function createShapes() {

	const model = new Group();
	const add = ( geometry, x, y, z, angle = 0 ) => {

		const mesh = new Mesh( geometry, new MeshStandardMaterial( { color: 0xb0b0b0, roughness: 1 } ) );
		mesh.position.set( x, y, z );
		mesh.rotation.y = angle;
		model.add( mesh );

	};

	add( new PlaneGeometry( 7, 5 ).rotateX( - Math.PI / 2 ), 0, 0, 0 );
	add( new BoxGeometry( 1, 1, 1 ), - 2.2, 0.5, 0, 0.35 );
	add( new CylinderGeometry( 0.5, 0.5, 1, 48 ), - 0.6, 0.5, 0.5 );
	add( new BoxGeometry( 1.6, 1, 0.04 ), 0.8, 0.5, - 0.6, - 0.2 );
	add( new SphereGeometry( 0.7, 10, 6 ), 2.4, 0.7, 0.5 );
	return { model, bounds: new Box3().setFromObject( model ) };

}

// bakes the selected map, and shows its settings and the view materials that use it
function onMapChange() {

	for ( const map in mapSettings ) {

		mapSettings[ map ].forEach( setting => setting.show( map === params.map ) );

	}

	const mode = bakeModes[ params.map ];
	bakeScene.background = mode.background;
	bakeScene.environment = mode.environment;
	pathTracer.clampDirect = mode.clamp;
	pathTracer.clampIndirect = mode.clamp;
	pathTracer.setShadingModel( mode.shadingModel );
	updateDenoiser();
	updateRoomLights();
	pathTracer.setScene( bakeScene, mode.camera );

	updateViewMaterials();

	loader.setDescription( DESCRIPTIONS[ params.map ] );

}

function updateDenoiser() {

	pathTracer.setDenoiser( params.denoise ? bakeModes[ params.map ].denoiser : null );

}

function updateAO() {

	const { shadingModel } = bakeModes[ 'ao map' ];
	shadingModel.radius.value = params.aoRadius;
	shadingModel.falloff.value = params.aoFalloff ? 1 : 0;
	pathTracer.reset();

}

// the pbr view uses the materials for the baked map, the original view the model's materials without it, and the
// map view the map alone
function updateViewMaterials() {

	for ( const { mesh, lightmapMaterial, aoMaterial, originalMaterial } of pbrMeshes ) {

		aoMaterial.aoMapIntensity = params.aoIntensity;
		if ( params.view === 'map' ) {

			mesh.material = mapMaterial;

		} else if ( params.view === 'original' ) {

			mesh.material = originalMaterial;

		} else {

			mesh.material = params.map === 'lightmap' ? lightmapMaterial : aoMaterial;

		}

	}

	// the lightmap's original view is lit by the sky it bakes
	const isLightmap = params.map === 'lightmap';
	ambientLight.visible = ! isLightmap;
	scene.environment = isLightmap && ( params.view === 'original' || reflectSky ) ? sky.texture : null;

}

// the direction toward the sun at the given elevation in degrees, from the west-southwest so it shines through the
// window. At 0 the sun's disc is just below the horizon
function getSunDirection( degrees ) {

	const azimuth = MathUtils.degToRad( 157.5 );
	const elevation = MathUtils.degToRad( degrees - SUN_DISC_RADIUS );
	return new Vector3(
		Math.cos( azimuth ) * Math.cos( elevation ),
		Math.sin( elevation ),
		Math.sin( azimuth ) * Math.cos( elevation ),
	);

}

// renders the sky for the sun's elevation, baked into the lightmap and reflected by the views
function updateSky() {

	sky.skyNode.sunPosition.value.copy( getSunDirection( params.sunElevation ) );
	sky.update( renderer );
	sky.texture.needsPMREMUpdate = true;

}

function onSunElevationChange() {

	updateSky();
	if ( params.map === 'lightmap' ) {

		pathTracer.updateEnvironment();

	}

}

// turns the room's lights on or off, and shows their panels while they're on. The ao map leaves them out
function updateRoomLights() {

	const isLightmap = params.map === 'lightmap';
	for ( const light of roomLights ) {

		const on = isLightmap && params[ light.userData.toggle ];
		light.visible = isLightmap;
		light.material.emissiveIntensity = on ? light.userData.intensity : 0;
		light.userData.panel.visible = on;

	}

	pathTracer.updateMaterials();

}

// light strips under the two runs of upper cabinets, either side of the hood, near their front edges. Measured
// from the scaled kitchen, relative to its bounds: the undersides are 1.4746 m up, from 0.06 to 0.49 m from the back
function createCabinetLights( bounds ) {

	const { min } = bounds;
	const runs = [
		[ 0.06, 1.21 ],
		[ 1.79, 2.33 ],
	];
	return runs.map( ( [ start, end ] ) => {

		const light = createLightPanel( 0xffeedd, 30, end - start - 0.04, 0.08 );
		light.position.set( min.x + ( start + end ) / 2, min.y + 1.4746 - 0.005, min.z + 0.42 );
		light.updateMatrixWorld( true );
		return light;

	} );

}

// a small square light panel in the middle of the ceiling, just under it
function createCeilingLight( bounds ) {

	const center = bounds.getCenter( new Vector3() );
	const light = createLightPanel( 0xfff4e6, 360, 0.2, 0.2 );
	light.position.set( center.x, bounds.max.y - 0.005, center.z );
	light.updateMatrixWorld( true );
	return light;

}

// a black, one sided emissive panel facing down, sampled as a light by the path tracer
function createLightPanel( color, intensity, width, height ) {

	const material = new MeshStandardMaterial( { color: 0x000000, emissive: color, emissiveIntensity: intensity } );
	const panel = new Mesh( new PlaneGeometry( width, height ), material );
	panel.rotation.x = Math.PI / 2;
	return panel;

}

function setMap( map ) {

	map.channel = 1;
	mapMaterial.map = map;
	for ( const { lightmapMaterial, aoMaterial } of pbrMeshes ) {

		if ( params.map === 'lightmap' ) {

			lightmapMaterial.lightMap = map;

		} else {

			aoMaterial.aoMap = map;

		}

	}

}

function onResize() {

	renderer.setSize( window.innerWidth, window.innerHeight );
	renderer.setPixelRatio( window.devicePixelRatio );

	camera.aspect = window.innerWidth / window.innerHeight;
	camera.updateProjectionMatrix();

}

function animate() {

	requestAnimationFrame( animate );

	pathTracer.renderSample();

	// shows the map as it bakes, until the finished map replaces it
	if ( ! pathTracer.complete ) {

		pathTracer.renderTo( bakeTarget );
		setMap( bakeTarget.texture );

	}

	if ( params.view === 'texture' ) {

		renderTexture( mapMaterial.map );

	} else {

		renderer.render( scene, camera );

	}

}

function renderTexture( map ) {

	const size = Math.min( window.innerWidth, window.innerHeight );
	mapNode.value = map;
	renderer.setViewport( ( window.innerWidth - size ) / 2, ( window.innerHeight - size ) / 2, size, size );
	textureQuad.render( renderer );
	renderer.setViewport( 0, 0, window.innerWidth, window.innerHeight );

}
