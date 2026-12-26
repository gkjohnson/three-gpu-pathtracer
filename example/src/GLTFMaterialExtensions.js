import { Color, NoColorSpace, SRGBColorSpace, Source } from 'three/webgpu';

// GLTFLoader plugins for material extensions it doesn't read yet. The fields are set after the scene is built, since
// GLTFLoader drops fields a material class doesn't define

// the proposed "KHR_materials_scatter"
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

// "KHR_materials_retroreflection"
export class GLTFMaterialsRetroreflectionExtension {

	constructor( parser ) {

		this.parser = parser;
		this.name = 'KHR_materials_retroreflection';

	}

	afterRoot( result ) {

		return forEachExtendedMaterial( this.parser, result, this.name, async ( material, extension ) => {

			material.retroreflectivity = extension.retroreflectionFactor ?? 0;
			if ( extension.retroreflectionTexture ) {

				material.retroreflectivityMap = await getTexture( this.parser, extension.retroreflectionTexture, NoColorSpace );

			}

		} );

	}

}

// "KHR_materials_diffuse_transmission", converted to the "KHR_materials_scatter" that replaces it, following its guideline
export class GLTFMaterialsDiffuseTransmissionExtension {

	constructor( parser ) {

		this.parser = parser;
		this.name = 'KHR_materials_diffuse_transmission';

	}

	afterRoot( result ) {

		return forEachExtendedMaterial( this.parser, result, this.name, async ( material, extension ) => {

			const diffuseTransmission = extension.diffuseTransmissionFactor ?? 0;
			// undefined on a MeshStandardMaterial
			const glass = material.transmission ?? 0;
			const transmission = glass + ( 1 - glass ) * diffuseTransmission;

			material.transmission = transmission;
			material.scatterStrength = transmission > 0 ? ( 1 - glass ) * diffuseTransmission / transmission : 0;
			material.scatterAnisotropy = 1.0;
			material.multiscatterColor = new Color().fromArray( extension.diffuseTransmissionColorFactor ?? [ 1, 1, 1 ] );

			// the strength texture's alpha becomes the transmission texture's red, unless glass would need them combined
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

// calls "callback" for each loaded material that uses the extension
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

// loads a glTF texture with its transform and color space
async function getTexture( parser, textureInfo, colorSpace ) {

	const params = {};
	await parser.assignTexture( params, 'map', textureInfo, colorSpace );
	return params.map;

}

// a copy of the texture with its alpha in the color channels, on its own image since the original may be shared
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
