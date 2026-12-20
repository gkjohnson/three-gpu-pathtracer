/** @import { Material, Texture, UniformNode } from 'three/webgpu' */
import { uniform } from 'three/tsl';
import { getEvaluateMaterialGraphFn, getHasEmissionGraphFn } from './materialGraph.wgsl.js';

/**
 * Builds node materials' TSL graphs into the surface record, as "ShadingModel.materialGraphs".
 * @private
 */
export class MaterialGraphs {

	constructor() {

		// each material with graphs and its outputs: the surface record "field", its "type" and the graph "node"
		this.graphs = [];
		this.graphIndices = new Map();

		// the textures the graphs sample, found as they build, each with a uniform holding its atlas descriptor, so
		// atlas changes don't rebuild the kernels
		/** @type {Map<Texture, UniformNode>} */
		this.descriptorUniforms = new Map();

		// fn evaluateMaterialGraph( hit, vertexData, view, surf: ptr<function, SurfaceRecord>, discarded: ptr<function, bool> )
		this.evaluateFn = null;

		// fn hasEmissionGraph( graphIndex: i32 ) -> bool
		this.hasEmissionFn = null;

	}

	/**
	 * Collects the materials' graphs for the shading model's outputs. Returns true if the kernels need rebuilding.
	 *
	 * @param {Array<Material>} materials
	 * @param {Array<{property:string,field:string,type:string,transform:(Function|undefined),write:(string|undefined)}>} outputs
	 * @returns {boolean}
	 */
	update( materials, outputs ) {

		const graphs = [];
		this.graphIndices.clear();
		materials.forEach( material => {

			// a fog volume's nodes draw its raster preview, while the path tracer reads its density directly
			// TODO: this check works around FogVolumeNodeMaterial putting its raster preview in "opacityNode". The preview's
			// uniforms update from the drawn mesh, so built into the kernels they throw in a compute dispatch, which has
			// none. Move the preview out of "opacityNode" so fog needs no check here, and skip graph outputs that use raster
			// only nodes, like object uniforms and viewport textures, rather than throwing on every dispatch
			if ( ! material.isNodeMaterial || material.isFogVolumeMaterial ) {

				return;

			}

			const materialOutputs = outputs
				.filter( ( { property } ) => material[ property ] )
				.map( ( { property, ...output } ) => ( { ...output, node: material[ property ] } ) );

			// TODO: share graphs that build to the same WGSL. Matching nodes isn't enough since graphs can read the material
			if ( materialOutputs.length > 0 ) {

				this.graphIndices.set( material, graphs.length );
				graphs.push( { material, outputs: materialOutputs } );

			}

		} );

		const changed = this.evaluateFn === null || ! areGraphsEqual( graphs, this.graphs );
		this.graphs = graphs;
		if ( changed ) {

			// new graphs can sample different textures, which their build finds again
			this.evaluateFn = getEvaluateMaterialGraphFn( graphs, this );
			this.hasEmissionFn = getHasEmissionGraphFn( graphs );
			this.descriptorUniforms.clear();

		}

		return changed;

	}

	/**
	 * Returns the material's "graphIndex", or -1 without graphs.
	 *
	 * @param {Material} material
	 * @returns {number}
	 */
	getGraphIndex( material ) {

		return this.graphIndices.get( material ) ?? - 1;

	}

	/**
	 * Returns the uniform holding a graph texture's atlas descriptor, adding the texture the first time the graphs
	 * sample it.
	 *
	 * @param {Texture} texture
	 * @returns {UniformNode}
	 */
	getDescriptorUniform( texture ) {

		const { descriptorUniforms } = this;
		if ( ! descriptorUniforms.has( texture ) ) {

			descriptorUniforms.set( texture, uniform( 0, 'int' ) );

		}

		return descriptorUniforms.get( texture );

	}

}

// whether the graphs have the same materials, each with the same nodes for the same fields
function areGraphsEqual( graphsA, graphsB ) {

	if ( graphsA.length !== graphsB.length ) {

		return false;

	}

	for ( let i = 0; i < graphsA.length; i ++ ) {

		const graphA = graphsA[ i ];
		const graphB = graphsB[ i ];
		if ( graphA.material !== graphB.material || graphA.outputs.length !== graphB.outputs.length ) {

			return false;

		}

		for ( let j = 0; j < graphA.outputs.length; j ++ ) {

			const outputA = graphA.outputs[ j ];
			const outputB = graphB.outputs[ j ];
			if ( outputA.node !== outputB.node || outputA.field !== outputB.field || outputA.type !== outputB.type ) {

				return false;

			}

		}

	}

	return true;

}
