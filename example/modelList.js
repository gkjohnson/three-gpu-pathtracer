import { BatchedMesh, Box3, BoxGeometry, BufferAttribute, BufferGeometry, CapsuleGeometry, Color, ConeGeometry, CylinderGeometry, DirectionalLight, Group, IcosahedronGeometry, MathUtils, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, PerspectiveCamera, Quaternion, RectAreaLight, Sphere, SphereGeometry, TorusGeometry, TorusKnotGeometry, Vector3 } from 'three';
import { MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
	color, float, vec2, vec3, vec4, mix, smoothstep, step, fract, dot, cos, atan, positionLocal, normalView, positionViewDirection,
	cameraViewMatrix, modelNormalMatrix, mx_noise_float, mx_fractal_noise_float, mx_fractal_noise_vec3, mx_cell_noise_float,
	mx_worley_noise_float,
} from 'three/tsl';
import { FogVolumeNodeMaterial } from 'three-gpu-pathtracer/webgpu';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const LDRAW_CREDIT = 'Model courtesy of the <a href="https://omr.ldraw.org/">LDraw Official Model Repository and Parts Library</a>.';
const MECABRICKS_CREDIT = 'Model courtesy of <a href="https://mecabricks.com/">MecaBricks library</a>.';
const LDRAW_MODELS_URL = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/models';

// the RenderMan teapot's parts, as in the depth of field demo: the pot, and the trim of its base ring and logo
const TEAPOT_POT_PARTS = [ 'teapot_Body_Hollow', 'teapot_Lid', 'teapot_Foot_Left_02', 'teapot_Foot_Right_02', 'teapot_Steps_02' ];
const TEAPOT_TRIM_PARTS = [ 'teapot_Base_02', 'renderman_Text' ];

// copies an attribute as floats, since the teapot's are quantized and can't be transformed
function toFloatAttribute( attribute ) {

	const array = new Float32Array( attribute.count * attribute.itemSize );
	for ( let i = 0; i < attribute.count; i ++ ) {

		for ( let c = 0; c < attribute.itemSize; c ++ ) {

			array[ i * attribute.itemSize + c ] = attribute.getComponent( i, c );

		}

	}

	return new BufferAttribute( array, attribute.itemSize );

}

// Returns the teapot's pot and trim parts, two units tall and standing on the origin, so patterns read from
// "positionLocal" line up across the parts, and the angle of its logo around the up axis
function getTeapot( model ) {

	model.updateMatrixWorld( true );
	const getPart = name => {

		const mesh = model.getObjectByName( name );
		const geometry = new BufferGeometry();
		geometry.setIndex( mesh.geometry.index );
		geometry.setAttribute( 'position', toFloatAttribute( mesh.geometry.attributes.position ) );
		geometry.setAttribute( 'normal', toFloatAttribute( mesh.geometry.attributes.normal ) );
		geometry.applyMatrix4( mesh.matrixWorld );
		geometry.computeBoundingBox();
		return geometry;

	};

	const pot = TEAPOT_POT_PARTS.map( getPart );
	const trim = TEAPOT_TRIM_PARTS.map( getPart );
	const parts = [ ...pot, ...trim ];

	const box = new Box3();
	parts.forEach( geometry => box.union( geometry.boundingBox ) );
	const center = box.getCenter( new Vector3() );
	const scale = 2 / ( box.max.y - box.min.y );
	parts.forEach( geometry => geometry.translate( - center.x, - box.min.y, - center.z ).scale( scale, scale, scale ) );

	// tangents around the up axis, which anisotropic materials brush along. The model has no uvs to derive them from
	parts.forEach( geometry => {

		const { position } = geometry.attributes;
		const tangents = new Float32Array( position.count * 4 );
		for ( let i = 0; i < position.count; i ++ ) {

			const x = position.getX( i );
			const z = position.getZ( i );
			const length = Math.hypot( x, z ) || 1;
			tangents[ i * 4 + 0 ] = - z / length;
			tangents[ i * 4 + 2 ] = x / length;
			tangents[ i * 4 + 3 ] = 1;

		}

		geometry.setAttribute( 'tangent', new BufferAttribute( tangents, 4 ) );

	} );

	const logo = trim[ TEAPOT_TRIM_PARTS.indexOf( 'renderman_Text' ) ];
	const logoCenter = logo.boundingBox.getCenter( new Vector3() );
	return { pot, trim, logoAngle: Math.atan2( logoCenter.x, logoCenter.z ) };

}

// Procedural node materials written in TSL, read in the teapot's space from "getTeapot"
function createTslMaterials() {

	const position = positionLocal;
	const unit = value => value.mul( 0.5 ).add( 0.5 );

	// Returns the view space normal bumped by "height", a cheap height field of the local position, from its gradient
	// by forward differences. "amount" scales the bump, so it can mask it
	// TODO: use three.js' derivative based "mx_heighttonormal" instead once the path tracer emulates "dFdx" and "dFdy".
	// three.js' "bumpMap" only bumps texture heights, so it's flat for procedural ones
	const bumpNormal = ( height, amount, epsilon = 0.002 ) => {

		const center = height( positionLocal );
		const difference = offset => height( positionLocal.add( offset ) ).sub( center );
		const gradient = vec3( difference( vec3( epsilon, 0, 0 ) ), difference( vec3( 0, epsilon, 0 ) ), difference( vec3( 0, 0, epsilon ) ) ).div( epsilon );

		// the gradient in view space, along the surface
		const viewGradient = cameraViewMatrix.mul( vec4( modelNormalMatrix.mul( gradient ), 0 ) ).xyz;
		const surfaceGradient = viewGradient.sub( normalView.mul( dot( viewGradient, normalView ) ) );
		return normalView.sub( surfaceGradient.mul( amount ) ).normalize();

	};

	// marble: white stone with dark veins where the warped stripes cross zero
	const marble = new MeshPhysicalNodeMaterial( { roughness: 0.15 } );
	const veins = mx_fractal_noise_float( position.mul( 1.5 ), 4 ).mul( 3 ).add( position.x.mul( 2 ) ).sin().abs().pow( 0.3 );
	marble.colorNode = mix( color( 0x30353a ), color( 0xf2eee8 ), veins );

	// lava: black crust islands over molten rock that glows from dark red at the crust's edge to yellow where it's
	// hottest, after CG Cookie's lava lesson. The crust is cracked
	const lava = new MeshPhysicalNodeMaterial( { roughness: 0.85 } );
	const lavaPosition = position.add( mx_fractal_noise_vec3( position.mul( 1.2 ), 3 ).mul( 0.35 ) );
	const field = unit( mx_fractal_noise_float( lavaPosition.mul( 1.6 ), 5 ) );
	const crust = smoothstep( 0.47, 0.53, field );
	const flow = unit( mx_noise_float( lavaPosition.mul( vec3( 6, 2, 6 ) ) ) );
	const molten = smoothstep( 0.5, 0.25, field ).mul( flow.mul( 0.4 ).add( 0.6 ) );
	const hotColor = mix( color( 0xff7010 ), color( 0xffe070 ), smoothstep( 0.6, 1, molten ) );
	const coolColor = mix( color( 0x400300 ), color( 0xff1e00 ), smoothstep( 0, 0.35, molten ) );
	lava.emissiveNode = mix( coolColor, hotColor, smoothstep( 0.3, 0.7, molten ) ).mul( molten.pow( 1.5 ).mul( 12 ).add( 0.3 ) ).mul( crust.oneMinus() );
	lava.colorNode = mix( color( 0x1a0a05 ), mix( color( 0x0c0b0b ), color( 0x2a2624 ), unit( mx_noise_float( position.mul( 18 ) ) ) ), crust );
	lava.normalNode = bumpNormal( p => mx_fractal_noise_float( p.mul( 16 ), 4 ).abs(), crust.mul( 0.005 ), 0.001 );

	// wood: after Larsson et al.'s and Cornell's solid wood models. Annual rings around a slightly leaning pith,
	// irregular from slow growth, each ramping from pale earlywood to darker latewood and dropping back sharply, with
	// darkness varying ring to ring, faint sunken pores along the fibers and broad color variation, under a clear coat
	const wood = new MeshPhysicalNodeMaterial( { roughness: 0.5, clearcoat: 1, clearcoatRoughness: 0.08 } );
	const getPith = p => p.add( vec3( p.y.mul( 0.08 ).add( 0.35 ), 0, p.y.mul( - 0.05 ).add( 0.2 ) ) );
	const getPores = p => smoothstep( 0.55, 0.9, unit( mx_noise_float( getPith( p ).mul( vec3( 90, 4, 90 ) ) ) ) ).mul( 0.08 );
	const pith = getPith( position );
	const ringPosition = pith.xz.length().add( mx_fractal_noise_float( pith.mul( vec3( 0.9, 0.25, 0.9 ) ), 3 ).mul( 0.12 ) ).mul( 6 );
	const ring = ringPosition.fract();
	const latewood = smoothstep( 0.35, 0.95, ring ).pow( 2 ).mul( smoothstep( 1, 0.97, ring ) );
	const pores = getPores( position );
	const earlywood = mix( color( 0xc89466 ), color( 0xd6a77a ), unit( mx_fractal_noise_float( pith.mul( vec3( 0.6, 0.2, 0.6 ) ), 2 ) ) );
	const latewoodColor = mix( color( 0x8a5530 ), color( 0x6e3f20 ), mx_cell_noise_float( ringPosition ) );
	wood.colorNode = mix( earlywood, latewoodColor, latewood.mul( 0.75 ) ).mul( pores.oneMinus() );
	wood.normalNode = bumpNormal( p => getPores( p ).negate(), 0.01 );

	// brushed metal: diagonal bands of anisotropic steel, brushed along the tangents around the up axis, between
	// shinier bands
	const brushed = new MeshPhysicalNodeMaterial( { color: 0xc8ccd0, metalness: 1 } );
	const band = step( 0.5, fract( atan( position.z, position.x ).mul( 10 / ( 2 * Math.PI ) ).add( position.y.mul( 2 ) ) ) );
	brushed.roughnessNode = mix( float( 0.15 ), float( 0.35 ), band );
	brushed.anisotropyNode = vec2( band.mul( 0.9 ), 0 );

	// thin film: hammered metal whose hue shifts with the angle to the viewer, as a soap film or anodized titanium, so
	// each dimple shifts the color
	const film = new MeshPhysicalNodeMaterial( { metalness: 1, roughness: 0.2 } );
	film.normalNode = bumpNormal( p => mx_worley_noise_float( p.mul( 8 ) ).pow( 2 ), 0.002 );
	const hue = dot( normalView, positionViewDirection ).mul( 1.5 ).add( mx_noise_float( position.mul( 2 ) ).mul( 0.3 ) );
	film.colorNode = cos( hue.add( vec3( 0, 0.33, 0.67 ) ).mul( Math.PI * 2 ) ).mul( 0.4 ).add( 0.6 );

	return [ marble, lava, wood, brushed, film ];

}

// Models that fake glass with a partially transparent material render as noise here, so swap those
// materials for a physical material with real transmission.
function convertOpacityToTransmission( model, ior = 1.5 ) {

	model.traverse( c => {

		if ( c.material ) {

			const material = c.material;
			if ( material.opacity < 0.65 && material.opacity > 0.2 ) {

				const newMaterial = new MeshPhysicalMaterial();
				for ( const key in material ) {

					if ( key in material ) {

						if ( material[ key ] === null ) {

							continue;

						}

						if ( material[ key ].isTexture ) {

							newMaterial[ key ] = material[ key ];

						} else if ( material[ key ].copy && material[ key ].constructor === newMaterial[ key ].constructor ) {

							newMaterial[ key ].copy( material[ key ] );

						} else if ( ( typeof material[ key ] ) === 'number' ) {

							newMaterial[ key ] = material[ key ];

						}

					}

				}

				newMaterial.opacity = 1.0;
				newMaterial.transmission = 1.0;
				newMaterial.ior = ior;

				const hsl = {};
				newMaterial.color.getHSL( hsl );
				hsl.l = Math.max( hsl.l, 0.35 );
				newMaterial.color.setHSL( hsl.h, hsl.s, hsl.l );

				c.material = newMaterial;

			}

		}

	} );

}

// the mecabricks exports use two dark golds that read as muddy brown when path traced
function mecaBricksGoldCorrection( model ) {

	model.traverse( c => {

		if ( c.material ) {

			if ( c.material.color.getHexString() === '7f4c0e' ) {

				c.material.color.set( 0xc2801f ).multiplyScalar( 0.9 );
				c.material.roughness = 0.45;
				c.material.metalness = 0.6;

			} else if ( c.material.color.getHexString() === '613708' ) {

				c.material.color.set( 0xc2801f );
				c.material.color.g *= 0.75;
				c.material.color.b *= 0.75;
				c.material.roughness = 0.45;
				c.material.metalness = 0.6;

			}

		}

	} );

}

// the ldraw models all share the same transparent brick handling and credit
function ldrawModel( file ) {

	return {
		url: `${ LDRAW_MODELS_URL }/${ file }`,
		credit: LDRAW_CREDIT,
		postProcess: model => convertOpacityToTransmission( model, 1.4 ),
	};

}

export const MODEL_LIST = {

	// the first entry is the model shown when no "model" search parameter is provided
	'NASA JPL M2020 Rover': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/nasa-m2020/Perseverance.glb',
		credit: 'Model credit NASA / JPL-Caltech',
	},

	'NASA JPL MER Rover': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/nasa-m2020/MER_static.glb',
		credit: 'Model credit NASA / JPL-Caltech',
	},

	'NASA JPL Ingenuity Helicopter': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/nasa-m2020/Ingenuity.glb',
		credit: 'Model credit NASA / JPL-Caltech',
	},

	'NASA JPL InSight Lander': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/nasa-m2020/InSight.glb',
		credit: 'Model credit NASA / JPL-Caltech',
	},

	'NASA JPL Juno': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/nasa-m2020/Juno.glb',
		credit: 'Model credit NASA / JPL-Caltech',
		rotation: [ Math.PI / 6, Math.PI / 5, 0 ],
	},

	// vehicles
	'Yamaha MT-09 SP': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/yamaha-mt-09-sp.glb',
		credit: 'Model by "VTX" on <a href="https://sketchfab.com/VTX_car">Sketchfab</a>.',
		rotation: [ 0, Math.PI, 0 ],
	},

	'Toyota Supra GT300': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/toyota-supra-gt300.glb',
		credit: 'Model by "vecarz" on <a href="https://sketchfab.com/heynic">Sketchfab</a>.',
	},

	'Jaguar XJ13': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/jaguar-xj13.glb',
		credit: 'Model by "vecarz" on <a href="https://sketchfab.com/heynic">Sketchfab</a>.',
		rotation: [ 0, Math.PI, 0 ],
	},

	'McLaren MP4/5': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/mclaren-mp4-5.glb',
		credit: 'Model by "vecarz" on <a href="https://sketchfab.com/heynic">Sketchfab</a>.',
	},

	'Jeep Wrangler Rubicon': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/jeep-wrangler-rubicon.glb',
		credit: 'Model by "vecarz" on <a href="https://sketchfab.com/heynic">Sketchfab</a>.',
	},

	'Ferrari LaFerrari Aperta': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/ferrari-laferrari-aperta.glb',
		credit: 'Model by "VTX" on <a href="https://sketchfab.com/VTX_car">Sketchfab</a>.',
		rotation: [ 0, Math.PI, 0 ],
	},

	'Lamborghini Huracan GT3': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/lamborghini-huracan-gt3.glb',
		credit: 'Model by "VTX" on <a href="https://sketchfab.com/VTX_car">Sketchfab</a>.',
	},

	'Range Rover': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/range-rover.glb',
		credit: 'Model by "VTX" on <a href="https://sketchfab.com/VTX_car">Sketchfab</a>.',
		rotation: [ 0, Math.PI, 0 ],
	},

	'Porsche 911 Stinger GTR': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/vehicles/porsche-911-stinger-gtr.glb',
		credit: 'Model by "VTX" on <a href="https://sketchfab.com/VTX_car">Sketchfab</a>.',
		rotation: [ 0, Math.PI, 0 ],
	},

	'Sasha Ring': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/sasha.glb',
		credit: 'Model by "saber7711" on <a href="https://blendswap.com/blend/29574">Blendswap</a>.',
		rotation: [ 0, 0, Math.PI / 4 ],
		stage: 'pedestal',
		envMap: 'Brown Photostudio 01',
		lighting: 'light box',
		postProcess: model => {

			let mat = null;
			model.traverse( c => {

				if ( c.material && c.material.name === 'Material.002' ) {

					mat = c.material;

				} else if ( c.material && c.material.transmission === 1.0 ) {

					c.material.dispersion = 1.0;

				}

			} );

			mat.roughness = 0.05;
			mat.color.lerp( mat.color.clone().set( 0xC47258 ), 0.45 );


		}
	},

	'Magie Noire Perfume': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/magie-noire.glb',
		credit: 'Model by "Bagoule" on <a href="https://blendswap.com/blend/30512">Blendswap</a>.',
		stage: 'none',
		envMap: 'none',

		// aperture refit from the source scene's f/0.45 at 82mm to the normalized model scale
		bokehSize: 28,
		focusDistance: 0.56,

		postProcess: model => {

			// the scene's light rig, stated in the normalized frame the model is scaled into
			const sphere = new Box3().setFromObject( model ).getBoundingSphere( new Sphere() );
			[
				{ size: 0.19, position: [ 0.25, 0.06, 0.29 ], rotation: [ - 0.071, - 0.275, - 0.266 ], intensity: 25, color: 0xffffff },
				{ size: 0.19, position: [ 0.59, 0.06, - 0.03 ], rotation: [ - 0.826, 1.176, - 0.452 ], intensity: 12.5, color: 0xe29e49 },
				{ size: 0.19, position: [ 0.24, - 0.1, - 0.32 ], rotation: [ Math.PI / 2, 0, 0 ], intensity: 15, color: 0x8f70f3 },
			].forEach( ( { size, position, rotation, intensity, color } ) => {

				const width = size * sphere.radius;
				const light = new RectAreaLight( color, intensity, width, width );
				light.position.set( ...position ).multiplyScalar( sphere.radius ).add( sphere.center );
				light.rotation.set( ...rotation );
				model.add( light );

			} );

		},
	},

	'Stormtrooper Fan Art': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/stormtrooper.glb',
		credit: 'Fan art model by "ScottGraham" on <a href="https://blendswap.com/blend/13953">Blendswap</a>.',
		stage: 'none',
		envMap: 'none',
		background: 'black',
		bokehSize: 10,
		focusDistance: 0.55,
	},

	'Monster Under The Bed': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blender-demo-files/monster.glb',
		credit: 'Model by Metin Seven, based on 2D concept art by Blake Stevenson, from the <a href="https://www.blender.org/download/demo-files/">Blender demo files</a>.',
		stage: 'none',
		envMap: 'none',

		postProcess: model => {

			// subsurface settings from the source Blender scene, whose random walk radius Cycles scales by 1 / ( 4 PI )
			const CYCLES_RANDOM_WALK_RADIUS_SCALE = 0.25 / Math.PI;
			const SUBSURFACE = {
				monster: { color: [ 0.352, 0.24, 0.8 ], radius: [ 1, 0.2, 0.1 ], scale: 3, clearcoat: 0.5 },
				hand: { color: [ 0.6, 0.348, 0.24 ], radius: [ 1, 0.2, 0.1 ], scale: 0.2, clearcoat: 0.125 },
			};

			// the exported lamps rely on a Blender shader trick, so they're replaced with area lights below
			const toRemove = [];
			model.traverse( c => {

				if ( c.material && c.material.emissive.getHex() !== 0 ) {

					toRemove.push( c );

				}

				const name = c.material && /^(monster|hand)/.exec( c.material.name );
				if ( name ) {

					const { color, scale, clearcoat } = SUBSURFACE[ name[ 1 ] ];
					const radius = SUBSURFACE[ name[ 1 ] ].radius.map( r => r * scale * CYCLES_RANDOM_WALK_RADIUS_SCALE );
					const distance = Math.min( ...radius );

					const material = new MeshPhysicalMaterial();
					MeshStandardMaterial.prototype.copy.call( material, c.material );
					material.color.set( 0xffffff );
					material.map = null;
					material.metalness = 0;
					material.metalnessMap = null;
					material.ior = 1.45;
					material.clearcoat = clearcoat;
					material.clearcoatRoughness = 0.2;
					material.transmission = 1;
					material.thickness = 1;
					material.scatterStrength = 1;
					material.multiscatterColor = new Color().setRGB( ...color );
					material.attenuationDistance = distance;
					material.attenuationColor.setRGB( ...radius.map( r => Math.exp( - distance / r ) ) );
					c.material = material;

				}

			} );

			toRemove.forEach( c => c.removeFromParent() );

			const LIGHTS = [
				// key and fill
				{ size: [ 2, 2 ], position: [ - 2.2, 4.2, 3 ], target: [ 0.1, 1.7, 0.3 ], intensity: 14 },
				{ size: [ 2, 2 ], position: [ 2.8, 1.4, 3.5 ], target: [ 0, 1, 0.5 ], intensity: 3 },

				// backlight
				{ size: [ 1.5, 1 ], position: [ 0.3, 1, - 2 ], target: [ 0, 0.8, 0 ], intensity: 25 },

				// wall and floor
				{ size: [ 2, 1 ], position: [ 0, 3.5, 0 ], target: [ 0, 1.8, - 2.4 ], intensity: 4 },
				{ size: [ 1.5, 1.5 ], position: [ - 3.4, 0.5, 0.5 ], target: [ 0, 0, 0.5 ], intensity: 5 },
				{ size: [ 1.5, 1.5 ], position: [ 3.4, 0.5, 0.5 ], target: [ 0, 0, 0.5 ], intensity: 5 },
			];

			LIGHTS.forEach( ( { size, position, target, intensity } ) => {

				const light = new RectAreaLight( 0xffcfa2, intensity, ...size );
				light.position.set( ...position );
				light.lookAt( ...target );
				model.add( light );

			} );

		}
	},

	'Lone Monk': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blender-demo-files/lone-monk.glb',
		credit: 'Model by Carlo Bergonzini / Monorender, from the <a href="https://www.blender.org/download/demo-files/">Blender demo files</a>.',
		stage: 'none',
	},

	'Stelton Theo Teapot Set': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/teapot.glb',
		credit: 'Model by "blendswapisweird" on <a href="https://blendswap.com/blend/22379">Blendswap</a>.',
		stage: 'none',
		envMap: 'Vestibule',
	},

	'TSL Teapots': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/renderman-teapot/renderman-teapot.glb',
		credit: 'Model courtesy of <a href="https://renderman.pixar.com/official-swatch">Pixar\'s RenderMan</a>.',
		postProcess: model => {

			const { pot, trim, logoAngle } = getTeapot( model );
			const trimMaterial = new MeshPhysicalMaterial( { color: 0xf0f0f0, roughness: 1 } );
			model.clear();

			// a ring of teapots, one per material, with one nearest the camera, all turned so their logos face the
			// default camera at ( - 1, 0, 1 )
			const materials = createTslMaterials();
			materials.forEach( ( material, i ) => {

				const angle = 3 * Math.PI / 4 + i * 2 * Math.PI / materials.length;
				const teapot = new Group();
				teapot.position.set( Math.cos( angle ), 0, Math.sin( angle ) ).multiplyScalar( 2.6 );
				teapot.rotation.y = Math.atan2( - 1, 1 ) - logoAngle;
				pot.forEach( geometry => teapot.add( new Mesh( geometry, material ) ) );
				trim.forEach( geometry => teapot.add( new Mesh( geometry, trimMaterial ) ) );
				model.add( teapot );

			} );

			// a closer view than the default, centered on the circle
			const camera = new PerspectiveCamera( 40, 1 );
			camera.position.set( - 1, 0.5, 1 ).normalize().multiplyScalar( 8.5 );
			camera.lookAt( 0, 0.6, 0 );
			model.add( camera );

		},
	},

	'Dining Room': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/dining-room.glb',
		credit: 'Model by "MaTTeSr" on <a href="https://blendswap.com/blend/18762">Blendswap</a>.',
		stage: 'none',
		envMap: 'none',
		useCache: true,

		// aperture refit from the source scene's f/6 at 35mm to the normalized model scale
		bokehSize: 1,
		focusDistance: 0.74,
	},

	'Dodge Challenger': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/dodge-challenger.glb',
		credit: 'Model by "kryptonmedia" on <a href="https://blendswap.com/blend/4046">Blendswap</a>.',
		rotation: [ 0, Math.PI / 2, 0 ],

		postProcess: model => {

			model.traverse( c => {

				if ( c.material && c.material.name === 'paint_w_stripes' ) {

					c.material.color.set( 0x7a0c0c );

				}

			} );

		},
	},

	'Tropical Island': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/tropical.glb',
		credit: 'Model by "ksyu3d" on <a href="https://blendswap.com/blend/29301">Blendswap</a>.',
		stage: 'floor',
		rotation: [ 0, Math.PI, 0 ],

		// the source scene's environment with the above rotation baked in
		envMap: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/blendswap/tropical-beach.hdr',

		postProcess: model => {

			// stand a camera in for the one dropped in conversion
			const camera = new PerspectiveCamera( 45, 1 );
			camera.position.set( 3.17, 3.11, - 2.62 );
			camera.lookAt( - 0.52, 0, 0.36 );
			model.add( camera );

		},
	},

	// bitterli rooms
	'Bedroom': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/bedroom.glb',
		credit: 'Model by "SlykDrako", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'The Breakfast Room': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/breakfast-room.glb',
		credit: 'Model by "Wig42", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'Contemporary Bathroom': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/contemporary-bathroom.glb',
		credit: 'Model by "Mareck", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'Country Kitchen': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/country-kitchen.glb',
		credit: 'Model by "Jay-Artist", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'The Grey & White Room': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/grey-and-white-room.glb',
		credit: 'Model by "Wig42", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'Salle de Bain': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/salle-de-bain.glb',
		credit: 'Model by "nacimus", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'The White Room': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/white-room.glb',
		credit: 'Model by "Jay-Artist", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		stage: 'none',
		useCache: true,
	},

	'The Wooden Staircase': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/wooden-staircase.glb',
		credit: 'Model by "Wig42", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		envMap: 'none',
		stage: 'none',
		useCache: true,
	},

	// devices
	'Coffee Maker': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/coffee-maker.glb',
		credit: 'Model by "cekuhnen", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		envMap: 'none',
		stage: 'none',
	},

	'Little Lamp': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/little-lamp.glb',
		credit: 'Model by "UP3D", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		envMap: 'none',
		stage: 'none',
	},

	'Headphone with Stand': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/devices/headphone-with-stand.glb',
		credit: 'Model by "Halil Kantarci" on <a href="https://sketchfab.com/">Sketchfab</a>.',
	},

	'Sony PlayStation 2': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/devices/sony-playstation-2.glb',
		credit: 'Model by "Ilgis (Dolgov) Fatykhov" on <a href="https://sketchfab.com/">Sketchfab</a>.',
	},

	'Sony TC-510-2 Tape Recorder': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/devices/sony-tc-510-2-tape-recorder.glb',
		credit: 'Model by "Ilgis (Dolgov) Fatykhov" on <a href="https://sketchfab.com/">Sketchfab</a>.',
	},

	'Sony Walkman WM-F2078': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/devices/sony-walkman-wm-f2078.glb',
		credit: 'Model by "Ilgis (Dolgov) Fatykhov" on <a href="https://sketchfab.com/">Sketchfab</a>.',
	},

	// 'Gelatinous Cube': {
	// 	url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/gelatinous-cube/scene.gltf',
	// 	credit: 'Model by "glenatron" on Sketchfab.',
	// 	rotation: [ 0, - Math.PI / 8, 0.0 ],
	// 	postProcess( model ) {

	// 		convertOpacityToTransmission( model );

	// 		const toRemove = [];
	// 		model.traverse( c => {

	// 			if ( c.material ) {

	// 				if ( c.material instanceof MeshPhysicalMaterial ) {

	// 					const material = c.material;
	// 					material.metalness = 0.0;
	// 					material.ior = 1.2;
	// 					material.map = null;

	// 					c.geometry.computeVertexNormals();

	// 				} else if ( c.material.opacity < 1.0 ) {

	// 					toRemove.push( c );

	// 				}

	// 			}

	// 		} );

	// 		toRemove.forEach( c => {

	// 			c.parent.remove( c );

	// 		} );

	// 	}
	// },

	'Octopus Tea': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/octopus-tea/scene.gltf',
		credit: 'Model by "AzTiZ" on Sketchfab.',
		postProcess( model ) {

			convertOpacityToTransmission( model );

			const toRemove = [];

			model.updateMatrixWorld();

			model.traverse( c => {

				if ( c.material ) {

					c.material.emissiveIntensity = 0;
					if ( c.material instanceof MeshPhysicalMaterial ) {

						const material = c.material;
						material.metalness = 0.0;
						if ( material.transmission === 1.0 ) {

							material.roughness = 0.0;
							material.metalness = 0.0;

							// 29 === glass
							// 27 === liquid top
							// 23 === liquid
							if ( c.name.includes( '29' ) ) {

								material.ior = 1.52;
								material.color.set( 0xffffff );

							} else {

								material.ior = 1.2;

							}

						}

					} else if ( c.material.opacity < 1.0 ) {

						toRemove.push( c );

					}

				}

			} );

			toRemove.forEach( c => {

				c.parent.remove( c );

			} );

		}
	},

	'Just a Girl': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/just-a-girl/scene.glb',
		credit: 'Model by "腱鞘炎の人" on Sketchfab.',
		postProcess( model ) {

			// the inverted hull outlines must not shadow the body they wrap
			model.traverse( c => {

				if ( c.isMesh && c.material.name.endsWith( ' solid' ) ) {

					c.visibleToShadowRays = false;

				}

			} );

		},
	},

	'Halo Twist Ring': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/ring-twist-halo/scene.glb',
		credit: 'Model credit NASA / JPL-Caltech',
		postProcess( model ) {

			convertOpacityToTransmission( model );

			model.traverse( c => {

				if ( c.material ) {

					if ( c.material instanceof MeshPhysicalMaterial ) {

						if ( c.material.transmission === 1.0 ) {

							const material = c.material;
							material.metalness = 0.0;
							material.ior = 1.8;
							material.color.set( 0xffffff );

						}

					}

				}

			} );

		}
	},

	'Poinsettia': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/generated/poinsettia/scene.glb',
		background: 'white',
		envMap: 'none',
		lighting: 'overhead strips',
		postProcess( model ) {

			// the leaves are thin sheets
			model.traverse( c => {

				if ( c.material && c.material.transmission > 0 ) {

					c.material.thickness = 0;

				}

			} );

		},
	},

	'Flight Helmet': {
		url: 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Models/master/2.0/FlightHelmet/glTF/FlightHelmet.gltf',
		credit: 'glTF Sample Model.',
	},

	'Dragon': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/bitterli-rendering-resources/dragon.glb',
		credit: 'Model by "Delatronic", from <a href="https://benedikt-bitterli.me/resources/">Benedikt Bitterli\'s rendering resources</a>.',
		rotation: [ 0, 0, 0 ],
		postProcess( model ) {

			// the scene is authored in arbitrary units, so the glass is tinted over a fraction of
			// the model size rather than a fixed distance
			const size = new Box3().setFromObject( model ).getSize( new Vector3() );

			const material = new MeshPhysicalMaterial();
			material.roughness = 0.15;
			material.metalness = 0;
			material.transmission = 1;
			material.ior = 1.6;
			material.thickness = 1;
			material.attenuationColor.set( 0xe8a441 );
			material.attenuationDistance = 0.1 * Math.max( size.x, size.y, size.z );

			model.traverse( c => {

				if ( c.material ) c.material = material;

			} );

		}
	},

	'Super Human': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/super-human/scene.glb',
		credit: 'Model by Davyd Vidiger on <a href="https://sketchfab.com/3d-models/super-human-7aa58e978b9f4357b8e73d8e0440c896">Sketchfab</a>, CC-BY 4.0.',
		postProcess( model ) {

			// skin as a scattering volume: a 0.2 unit mean free path scaled per channel by [ 1, 0.5, 0.25 ]
			const SKIN_RADIUS = [ 0.2, 0.1, 0.05 ];
			const distance = Math.min( ...SKIN_RADIUS );

			model.traverse( c => {

				if ( c.material && c.material.name === 'blinn1SG' ) {

					const material = new MeshPhysicalMaterial();
					MeshStandardMaterial.prototype.copy.call( material, c.material );
					material.color.set( 0xffffff );

					// the skin's color comes from the volume rather than the model's emissive texture
					material.emissive.set( 0x000000 );
					material.emissiveMap = null;
					material.roughness = 0.45;
					material.metalness = 0;
					material.ior = 1.4;
					material.transmission = 1;
					material.thickness = 1;
					material.scatterStrength = 1;
					material.multiscatterColor = new Color().setRGB( 0.9, 0.6, 0.48 );
					material.attenuationDistance = distance;
					material.attenuationColor.setRGB( ...SKIN_RADIUS.map( r => Math.exp( - distance / r ) ) );
					c.material = material;

				}

			} );

		}
	},

	'Happy Buddha': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/happy-buddha/buddha.glb',
		credit: 'Model from the <a href="http://graphics.stanford.edu/data/3Dscanrep/">Stanford 3D Scanning Repository</a>, via <a href="https://casual-effects.com/data/">Morgan McGuire\'s Computer Graphics Archive</a>.',
		rotation: [ 0, Math.PI, 0 ],
		postProcess( model ) {

			// the scattering distance is a fraction of the model size rather than a fixed distance
			const size = new Box3().setFromObject( model ).getSize( new Vector3() );

			// red wax - red travels furthest before scattering so thin areas glow
			const material = new MeshPhysicalMaterial();
			material.roughness = 0.35;
			material.metalness = 0;
			material.transmission = 1;
			material.ior = 1.45;
			material.thickness = 1;
			material.scatterStrength = 1;
			material.multiscatterColor = new Color().setRGB( 0.4, 0.025, 0.015 );
			material.attenuationDistance = 0.01 * Math.max( size.x, size.y, size.z );
			material.attenuationColor.setRGB( Math.exp( - 1 ), Math.exp( - 1 / 0.25 ), Math.exp( - 1 / 0.17 ) );

			model.traverse( c => {

				if ( c.material ) c.material = material;

			} );

			// the viewer's default view pulled back a little, in model space before the rotation above
			const camera = new PerspectiveCamera( 45, 1 );
			camera.position.set( 1.29, 0.5, - 1.29 );
			camera.lookAt( 0.02, 0.05, - 0.02 );
			model.add( camera );

		}
	},

	'Stalenhag Winter': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/colourdrafts/scene.glb',
		credit: 'Model by "ganzhugav" on Sketchfab',
		postProcess( model ) {

			// a cylinder of fog around the whole diorama
			const box = new Box3().setFromObject( model );
			const fog = new Mesh( new CylinderGeometry( 0.5, 0.5, 1, 20 ), new FogVolumeNodeMaterial( {
				color: 0x666666,
				density: 1.5,
			} ) );

			fog.scale.subVectors( box.max, box.min );
			fog.scale.x += 0.1;
			fog.scale.y += 0.01;
			fog.scale.z += 0.1;
			fog.scale.x = fog.scale.z = Math.max( fog.scale.x, fog.scale.z );

			box.getCenter( fog.position );
			fog.position.y += 0.02;

			const sun = new DirectionalLight( 0xfff1dd, 80 );
			sun.position.set( 1, 0.4, - 1 );
			sun.target.position.set( - 1, - 0.4, 1 );
			sun.add( sun.target );

			const camera = new PerspectiveCamera( 45, 1, 0.025, 500 );
			camera.position.set( - 0.078, 0.11, 0.11 );
			camera.rotation.set( 0.04, - 0.51, 0.02 );

			model.add( fog, sun, camera );

		},
		background: 'black',
		envMap: 'none',
		stage: 'none',
	},

	'Crab Sculpture': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/threedscans/Crab.glb',
		rotation: [ - 2 * Math.PI / 4, 0, 0 ],
		credit: 'Model courtesy of threedscans.com.',
		postProcess( model ) {

			model.traverse( c => {

				if ( c.material ) c.material.color.set( 0xdddddd );

			} );

		}
	},

	'Batched Mesh': {
		// a sphere covered in shapes, with a geometry, transform and color for each, as one BatchedMesh
		generateScene() {

			const count = 1000;

			// shapes around one unit in size, all indexed as a BatchedMesh requires
			const geometries = [
				new SphereGeometry( 0.5, 48, 24 ),
				new BoxGeometry( 0.75, 0.75, 0.75 ),
				new TorusGeometry( 0.38, 0.16, 24, 64 ),
				new TorusKnotGeometry( 0.32, 0.11, 128, 16 ),
				new ConeGeometry( 0.45, 0.9, 48 ),
				new CylinderGeometry( 0.35, 0.35, 0.75, 48 ),
				new CapsuleGeometry( 0.25, 0.5, 16, 32 ),
				mergeVertices( new IcosahedronGeometry( 0.5 ) ),
			];

			const vertexCount = geometries.reduce( ( sum, geometry ) => sum + geometry.attributes.position.count, 0 );
			const indexCount = geometries.reduce( ( sum, geometry ) => sum + geometry.index.count, 0 );
			const material = new MeshPhysicalMaterial( { roughness: 0.35, clearcoat: 1, clearcoatRoughness: 0.1 } );
			const mesh = new BatchedMesh( count, vertexCount, indexCount, material );
			const geometryIds = geometries.map( geometry => mesh.addGeometry( geometry ) );
			const colors = [ 0xe63946, 0xf4a261, 0xe9c46a, 0x2a9d8f, 0x457b9d, 0xf1faee ].map( hex => new Color( hex ) );

			MathUtils.seededRandom( 1 );

			const up = new Vector3( 0, 1, 0 );
			const position = new Vector3();
			const quaternion = new Quaternion();
			const scale = new Vector3();
			const matrix = new Matrix4();
			const spacing = Math.sqrt( 4 * Math.PI / count );
			for ( let i = 0; i < count; i ++ ) {

				// evenly spaced points on a sphere
				const y = 1 - 2 * ( i + 0.5 ) / count;
				const theta = i * Math.PI * ( 3 - Math.sqrt( 5 ) );
				position.setFromSphericalCoords( 1, Math.acos( y ), theta );
				quaternion.setFromUnitVectors( up, position );
				scale.setScalar( spacing * MathUtils.lerp( 0.9, 1.25, MathUtils.seededRandom() ) );
				matrix.compose( position, quaternion, scale );

				const id = mesh.addInstance( geometryIds[ Math.floor( MathUtils.seededRandom() * geometryIds.length ) ] );
				mesh.setMatrixAt( id, matrix );
				mesh.setColorAt( id, colors[ Math.floor( MathUtils.seededRandom() * colors.length ) ] );

			}

			return mesh;

		},
	},

	'LEGO Allied Avenger': ldrawModel( '6887-1 - Allied Avenger.mpd' ),

	'LEGO Apollo 11 Lander': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/mecabricks/apollo-11-lunar-lander/lunar-lander.dae',
		postProcess: mecaBricksGoldCorrection,
		credit: MECABRICKS_CREDIT,
		rotation: [ 0, - Math.PI * 0.6, 0 ],
	},

	'LEGO B-wing Starfighter': ldrawModel( '10227-1 - B-wing Starfighter.mpd' ),
	'LEGO Bennys Spaceship': ldrawModel( '70816 - Bennys Spaceship Spa_kOdSy6E.mpd' ),
	'LEGO Blizzard Baron': ldrawModel( '6879-1 - Blizzard Baron.mpd' ),
	'LEGO Ice Station Odyssey': ldrawModel( '6983-1 - Ice Station Odyssey.mpd' ),
	'LEGO Ice Tunnelator': ldrawModel( '6814-1 - Ice Tunnelator.mpd' ),

	'LEGO Lunar Vehicle': {
		url: 'https://raw.githubusercontent.com/mrdoob/three.js/r150/examples/models/ldraw/officialLibrary/models/1621-1-LunarMPVVehicle.mpd_Packed.mpd',
		rotation: [ Math.PI, - Math.PI / 2, 0 ],
		credit: LDRAW_CREDIT,
		postProcess: model => convertOpacityToTransmission( model, 1.4 ),
	},

	'LEGO NASA Mars Rover': {
		url: 'https://raw.githubusercontent.com/gkjohnson/3d-demo-data/main/models/mecabricks/nasa-mars-curiosity-rover.dae',
		postProcess: mecaBricksGoldCorrection,
		credit: MECABRICKS_CREDIT,
	},

	'LEGO Stellar Recon Voyager': ldrawModel( '6956-1 - Stellar Recon Voyager.mpd' ),
	'LEGO Super Model Building Instruction': ldrawModel( '6861-2 - Super Model Building Instruction.mpd' ),

	'LEGO UCS AT-ST': {
		url: 'https://raw.githubusercontent.com/mrdoob/three.js/r150/examples/models/ldraw/officialLibrary/models/10174-1-ImperialAT-ST-UCS.mpd_Packed.mpd',
		credit: LDRAW_CREDIT,
		postProcess: model => convertOpacityToTransmission( model, 1.4 ),
	},

	'LEGO UCS Imperial Star Destroyer': ldrawModel( '10030-1 - Imperial Star Destroyer - UCS.mpd' ),
	'LEGO UCS Millennium Falcon': ldrawModel( '10179-1 - Millennium Falcon - UCS.mpd' ),
	'LEGO UCS TIE Interceptor': ldrawModel( '7181 - TIE Interceptor - UCS.mpd' ),
	'LEGO UCS X-wing Fighter': ldrawModel( '7191 - X-wing Fighter - UCS.mpd' ),

};
