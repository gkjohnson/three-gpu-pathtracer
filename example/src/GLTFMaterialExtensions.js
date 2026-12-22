import { Color, NoColorSpace, SRGBColorSpace, Source } from 'three/webgpu';

// GLTFLoader plugins assigning the glTF material extensions that GLTFLoader doesn't read yet to the MeshPhysicalMaterial
// fields the path tracer supports, e.g.
// new GLTFLoader().register( parser => new GLTFMaterialsScatterExtension( parser ) )
// The fields are assigned once the scene is built, since GLTFLoader only passes on fields a material class defines.

// "KHR_materials_scatter"'s anisotropy for a surface that scatters forward only, which its guideline for
// "KHR_materials_diffuse_transmission" uses
const FORWARD_SCATTER_ANISOTROPY = 0.999;

// The proposed "KHR_materials_scatter": "scatterStrength", "scatterStrengthMap", "multiscatterColor",
// "multiscatterColorMap" and "scatterAnisotropy", which scatter in a volume or through a thin walled surface
export class GLTFMaterialsScatterExtension {

	constructor( parser ) {

		this.parser = parser;
		this.name = 'KHR_materials_scatter';

	}

	afterRoot( result ) {

		return forEachExtendedMaterial( this.parser, result, this.name, async ( material, extension ) => {

			material.scatterStrength = extension.scatterStrengthFactor ?? 0;
			material.multiscatterColor = new Color().fromArray( extension.multiscatterColorFactor ?? [ 1, 1, 1 ] );
			material.scatterAnisotropy = extension.scatterAnisotropy ?? 0;

			if ( extension.scatterStrengthTexture ) {

				material.scatterStrengthMap = await getTexture( this.parser, extension.scatterStrengthTexture, NoColorSpace );

			}

			if ( extension.multiscatterColorTexture ) {

				material.multiscatterColorMap = await getTexture( this.parser, extension.multiscatterColorTexture, SRGBColorSpace );

			}

		} );

	}

}

// "KHR_materials_diffuse_transmission", read as the thin walled "KHR_materials_scatter" that replaces it, following its
// guideline: the diffuse transmission is a transmission that scatters forward only, in the diffuse transmission color.
// A transmission the material already has passes the diffuse transmission's share of the rest as glass
export class GLTFMaterialsDiffuseTransmissionExtension {

	constructor( parser ) {

		this.parser = parser;
		this.name = 'KHR_materials_diffuse_transmission';

	}

	afterRoot( result ) {

		return forEachExtendedMaterial( this.parser, result, this.name, async ( material, extension ) => {

			const diffuseTransmission = extension.diffuseTransmissionFactor ?? 0;
			// a material with no other physical extension loads as a MeshStandardMaterial, without a transmission
			const glass = material.transmission ?? 0;
			const transmission = glass + ( 1 - glass ) * diffuseTransmission;

			material.transmission = transmission;
			material.scatterStrength = transmission > 0 ? ( 1 - glass ) * diffuseTransmission / transmission : 0;
			material.scatterAnisotropy = FORWARD_SCATTER_ANISOTROPY;
			material.multiscatterColor = new Color().fromArray( extension.diffuseTransmissionColorFactor ?? [ 1, 1, 1 ] );

			// the strength texture moves from its alpha channel to the transmission texture's red one. Only without a
			// transmission of its own, which would need the two combined
			if ( extension.diffuseTransmissionTexture && glass === 0 ) {

				const texture = await getTexture( this.parser, extension.diffuseTransmissionTexture, NoColorSpace );
				material.transmissionMap = getAlphaAsRedTexture( texture );

			}

			if ( extension.diffuseTransmissionColorTexture ) {

				material.multiscatterColorMap = await getTexture( this.parser, extension.diffuseTransmissionColorTexture, SRGBColorSpace );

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

// A copy of the texture with its alpha channel in every color channel, and the same sampling and transform. It gets its
// own image, since the texture's may be shared with other maps
function getAlphaAsRedTexture( texture ) {

	const { image } = texture;
	const canvas = document.createElement( 'canvas' );
	canvas.width = image.width;
	canvas.height = image.height;

	const context = canvas.getContext( '2d' );
	context.drawImage( image, 0, 0 );

	const imageData = context.getImageData( 0, 0, canvas.width, canvas.height );
	const { data } = imageData;
	for ( let i = 0, l = data.length; i < l; i += 4 ) {

		const alpha = data[ i + 3 ];
		data[ i ] = alpha;
		data[ i + 1 ] = alpha;
		data[ i + 2 ] = alpha;
		data[ i + 3 ] = 255;

	}

	context.putImageData( imageData, 0, 0 );

	const result = texture.clone();
	result.source = new Source( canvas );
	result.needsUpdate = true;
	return result;

}
