import { Color, NoColorSpace, SRGBColorSpace } from 'three/webgpu';

// GLTFLoader plugins assigning the glTF material extensions that GLTFLoader doesn't read yet to the MeshPhysicalMaterial
// fields the path tracer supports, e.g.
// new GLTFLoader().register( parser => new GLTFMaterialsDiffuseTransmissionExtension( parser ) )
// The fields are assigned once the scene is built, since GLTFLoader only passes on fields a material class defines.

// "KHR_materials_diffuse_transmission": "diffuseTransmission", "diffuseTransmissionMap", "diffuseTransmissionColor" and
// "diffuseTransmissionColorMap"
export class GLTFMaterialsDiffuseTransmissionExtension {

	constructor( parser ) {

		this.parser = parser;
		this.name = 'KHR_materials_diffuse_transmission';

	}

	afterRoot( result ) {

		return forEachExtendedMaterial( this.parser, result, this.name, async ( material, extension ) => {

			material.diffuseTransmission = extension.diffuseTransmissionFactor ?? 0;
			material.diffuseTransmissionColor = new Color().fromArray( extension.diffuseTransmissionColorFactor ?? [ 1, 1, 1 ] );

			if ( extension.diffuseTransmissionTexture ) {

				material.diffuseTransmissionMap = await getTexture( this.parser, extension.diffuseTransmissionTexture, NoColorSpace );

			}

			if ( extension.diffuseTransmissionColorTexture ) {

				material.diffuseTransmissionColorMap = await getTexture( this.parser, extension.diffuseTransmissionColorTexture, SRGBColorSpace );

			}

		} );

	}

}

// the proposed "KHR_materials_scatter", for subsurface scattering in volumes: "scatterStrength", "multiscatterColor" and
// "scatterAnisotropy". Its textures aren't supported
export class GLTFMaterialsScatterExtension {

	constructor( parser ) {

		this.parser = parser;
		this.name = 'KHR_materials_scatter';

	}

	afterRoot( result ) {

		return forEachExtendedMaterial( this.parser, result, this.name, async ( material, extension ) => {

			if ( extension.scatterStrengthFactor !== undefined ) {

				material.scatterStrength = extension.scatterStrengthFactor;

			}

			if ( extension.multiscatterColorFactor !== undefined ) {

				material.multiscatterColor = new Color().fromArray( extension.multiscatterColorFactor );

			}

			if ( extension.scatterAnisotropy !== undefined ) {

				material.scatterAnisotropy = extension.scatterAnisotropy;

			}

		} );

	}

}

// calls "callback" with each material in the loaded scenes whose glTF material uses the extension, and its extension
async function forEachExtendedMaterial( parser, result, name, callback ) {

	const materialDefs = parser.json.materials ?? [];
	const materials = new Set();
	for ( const scene of result.scenes ) {

		scene.traverse( c => {

			if ( c.material ) {

				const list = Array.isArray( c.material ) ? c.material : [ c.material ];
				list.forEach( material => materials.add( material ) );

			}

		} );

	}

	const promises = [];
	for ( const material of materials ) {

		const association = parser.associations.get( material );
		const extension = association && materialDefs[ association.materials ]?.extensions?.[ name ];
		if ( extension ) {

			promises.push( callback( material, extension ) );

		}

	}

	await Promise.all( promises );

}

// the texture a glTF texture info refers to, with its transform and color space
async function getTexture( parser, textureInfo, colorSpace ) {

	const params = {};
	await parser.assignTexture( params, 'map', textureInfo, colorSpace );
	return params.map;

}
