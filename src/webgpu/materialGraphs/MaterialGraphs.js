/** @import { Material, Texture } from 'three/webgpu' */
import { getEvaluateMaterialGraphFn } from './materialGraph.wgsl.js';
import { getTextureNodes } from './MaterialGraphBuilder.js';

/**
 * Builds node materials' TSL graphs into the surface record. Set with `ShadingModel.setMaterialGraphs`.
 */
export class MaterialGraphs {

	constructor() {

		// each material with graphs, its outputs: the surface record "field", its "type" and the graph "node", and the
		// texture nodes the graphs sample
		this.graphs = [];
		this.graphIndices = new Map();

		// the textures the graphs sample, which the shading model adds to its texture atlas
		/** @type {Array<Texture>} */
		this.textures = [];

		// fn evaluateMaterialGraph( hit, vertexData, view, surf: ptr<function, SurfaceRecord> )
		this.evaluateFn = null;

	}

	/**
	 * Collects the materials' graphs for the shading model's outputs, and the textures they sample. Returns true if
	 * the kernels need rebuilding.
	 *
	 * @param {Array<Material>} materials
	 * @param {Array<{property:string,field:string,type:string}>} outputs
	 * @returns {boolean}
	 */
	update( materials, outputs ) {

		const graphs = [];
		this.graphIndices.clear();
		materials.forEach( material => {

			if ( ! material.isNodeMaterial ) {

				return;

			}

			const materialOutputs = outputs
				.filter( ( { property } ) => material[ property ] )
				.map( ( { property, field, type } ) => ( { field, type, node: material[ property ] } ) );

			// TODO: share graphs that build to the same WGSL. Matching nodes isn't enough since graphs can read the material
			if ( materialOutputs.length > 0 ) {

				const textures = getTextureNodes( materialOutputs.map( ( { node } ) => node ) );
				this.graphIndices.set( material, graphs.length );
				graphs.push( { material, outputs: materialOutputs, textures } );

			}

		} );

		const changed = this.evaluateFn === null || ! areGraphsEqual( graphs, this.graphs );
		this.graphs = graphs;
		this.textures = graphs.flatMap( graph => graph.textures.map( node => node.value ) );
		if ( changed ) {

			this.evaluateFn = getEvaluateMaterialGraphFn( graphs );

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

}

// whether the graphs have the same materials, each with the same nodes for the same fields, sampling the same textures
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

		// the textures' atlas descriptors are built into the kernels
		if ( graphA.textures.length !== graphB.textures.length ) {

			return false;

		}

		for ( let j = 0; j < graphA.textures.length; j ++ ) {

			const textureA = graphA.textures[ j ];
			const textureB = graphB.textures[ j ];
			if ( textureA !== textureB || textureA.value !== textureB.value ) {

				return false;

			}

		}

	}

	return true;

}
