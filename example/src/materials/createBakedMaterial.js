/** @import { Material, Node } from 'three/webgpu' */
import { Color, MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
	materialColor,
	materialEmissive,
	materialMetalness,
	materialRoughness,
	mix,
	normalView,
	positionViewDirection,
	texture,
	uniform,
	vec3,
	vec4,
	vertexColor,
} from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

const WHITE = /* @__PURE__ */ new Color( 1, 1, 1 );

// the share of light a surface reflects over all directions, after Karis' "Physically Based Shading on Mobile"
const getReflectanceFn = /* @__PURE__ */ wgslTagFn/* wgsl */`
	fn getReflectance( f0: vec3f, roughness: f32, NdotV: f32 ) -> vec3f {

		let r = roughness * vec4f( - 1.0, - 0.0275, - 0.572, 0.022 ) + vec4f( 1.0, 0.0425, 1.04, - 0.04 );
		let a = min( r.x * r.x, exp2( - 9.28 * NdotV ) ) * r.x + r.y;
		let scale = vec2f( - 1.04, 1.04 ) * a + r.zw;
		return f0 * scale.x + scale.y;

	}
`;

/**
 * Creates a material lit only by baked light, including light scattered through thin surfaces like leaves.
 *
 * @param {Material} source
 * @param {Node} light - The irradiance baked on the surface.
 * @param {Node} [otherLight] - The irradiance baked on the other side of a thin surface.
 * @returns {MeshPhysicalNodeMaterial}
 */
export function createBakedMaterial( source, light, otherLight = null ) {

	const { transmission = 0, ior = 1.5 } = source;
	const material = new MeshPhysicalNodeMaterial().copy( source );
	material.transmission = 0;

	// all of the light is in the emissive color
	material.lights = false;
	material.colorNode = vec4( 0, 0, 0, 1 );

	// what's left of the surface's own color
	let color = vec4( materialColor ).rgb.mul( 1 - transmission );
	if ( source.vertexColors ) {

		color = color.mul( vertexColor().rgb );

	}

	const NdotV = normalView.dot( positionViewDirection ).clamp();
	const f0 = mix( vec3( ( ( ior - 1 ) / ( ior + 1 ) ) ** 2 ), color, materialMetalness );
	const reflectance = getReflectanceFn( { f0, roughness: materialRoughness, NdotV } );
	const diffuse = vec3( 1 ).sub( reflectance ).mul( materialMetalness.oneMinus() );
	let reflected = light.mul( reflectance );
	if ( otherLight !== null ) {

		// the share of the light that scatters back and through, and its color
		const scatter = transmission * source.scatterStrength;
		const forward = 0.5 * ( 1 + source.scatterAnisotropy );
		let scatterColor = uniform( new Color().copy( source.multiscatterColor ?? WHITE ) );
		if ( source.multiscatterColorMap ) {

			scatterColor = scatterColor.mul( texture( source.multiscatterColorMap ).rgb );

		}

		color = color.add( scatterColor.mul( scatter * ( 1 - forward ) ) );
		reflected = reflected.add( scatterColor.mul( scatter * forward ).mul( otherLight ).mul( diffuse ) );

	}

	reflected = reflected.add( color.mul( light ).mul( diffuse ) );
	material.emissiveNode = materialEmissive.add( reflected.div( Math.PI ) );
	return material;

}
