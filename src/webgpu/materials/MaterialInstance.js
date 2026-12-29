/** @import { NodeMaterial } from 'three/webgpu' */
import { Material } from 'three/webgpu';

// properties that belong to a single material
const OWN_PROPERTIES = [ 'uuid', 'version', '_listeners' ];

// TODO: switch to three.js' "NodeMaterialInstance" once its instances can set their own nodes
/**
 * A copy of a node material that shares its shader. Unlike three.js' `NodeMaterialInstance`, each instance can also
 * set its own nodes. Instances with the same nodes share a shader.
 *
 * Values are read with `materialReference`. Set `needsUpdate` after changing a node on a material that's been drawn.
 */
export class MaterialInstance extends Material {

	/**
	 * @param {NodeMaterial|MaterialInstance} source - The material to start from.
	 */
	constructor( source ) {

		super();

		for ( const key of Object.keys( source ) ) {

			if ( ! OWN_PROPERTIES.includes( key ) ) {

				this[ key ] = source[ key ];

			}

		}

		// the material that builds the shader
		this.nodeMaterial = source.nodeMaterial ?? source;

	}

	customProgramCacheKey() {

		let result = `${ this.nodeMaterial.uuid },${ this.nodeMaterial.version }`;
		for ( const key of Object.keys( this ) ) {

			if ( this[ key ]?.isNode ) {

				result += `,${ key }:${ this[ key ].getCacheKey() }`;

			}

		}

		return result;

	}

	build( builder ) {

		// build the original material with this instance's nodes and settings
		Object.assign( Object.create( this.nodeMaterial ), this ).build( builder );

	}

}
