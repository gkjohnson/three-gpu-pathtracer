import { wgslTagFn, wgslTagCode, contextProxy } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';
import { getMaterialGraphFn, setMaterialGraphHitFn, graphGlobals, toGraphRecord } from './MaterialGraphBuilder.js';

const attributesStruct = /* @__PURE__ */ contextProxy( 'bvhData.structs.attributes' );
const surfaceRecordStruct = /* @__PURE__ */ contextProxy( 'shadingModel.structs.surfaceRecord' );
const objectsStorage = /* @__PURE__ */ contextProxy( 'bvhData.storage.objects' );
const materialsStorage = /* @__PURE__ */ contextProxy( 'shadingModel.storage.materials' );

// Returns the function running the graphs of the hit's material, writing their outputs to "surf" and whether a graph
// discarded the point to "discarded". The textures the graphs sample are added to "materialGraphs"
// TODO: add the ray state, like the pixel and bounce, to the graph globals for the graphs that read them
export function getEvaluateMaterialGraphFn( graphs, materialGraphs ) {

	// a switch case per material, setting each field it has a graph for, in order, so later graphs read earlier ones
	const cases = graphs.map( ( { material, outputs }, index ) => {

		const assignments = outputs.map( ( { field, type, node, transform, write } ) => {

			const graphNode = transform ? transform( node ) : node;
			const graphFn = getMaterialGraphFn( `materialGraph${ index }_${ field }`, material, graphNode, type, materialGraphs );
			if ( write ) {

				return wgslTagCode/* wgsl */`{ let value = ${ graphFn }(); ${ toGraphRecord( write ) } }`;

			}

			return wgslTagCode/* wgsl */`graphSurf.${ field } = ${ graphFn }();`;

		} );

		return wgslTagCode/* wgsl */`
			case ${ index }: {

				${ joinCode( assignments ) }

			}
		`;

	} );

	return wgslTagFn/* wgsl */`
		fn evaluateMaterialGraph(
			hit: ${ hitRecordStruct },
			vertexData: ${ attributesStruct },
			view: vec3f,
			surf: ptr<function, ${ surfaceRecordStruct }>,
			discarded: ptr<function, bool>,
		) -> void {

			${ [ graphGlobals ] }
			${ setMaterialGraphHitFn }( hit, vertexData, view, *surf );

			let materialIndex = ${ objectsStorage }[ hit.objectIndex ].materialIndex;
			switch ( ${ materialsStorage }[ materialIndex ].graphIndex ) {

				${ joinCode( cases ) }
				default: {}

			}

			*surf = graphSurf;
			*discarded = graphDiscarded;

		}
	`;

}

// Returns the function telling whether a material's graphs write its "emission"
export function getHasEmissionGraphFn( graphs ) {

	const indices = [];
	graphs.forEach( ( { outputs }, index ) => {

		if ( outputs.some( ( { field } ) => field === 'emission' ) ) {

			indices.push( index );

		}

	} );

	const cases = indices.length === 0 ? '' : /* wgsl */`
		case ${ indices.join( ', ' ) }: {

			return true;

		}
	`;

	return wgslTagFn/* wgsl */`
		fn hasEmissionGraph( graphIndex: i32 ) -> bool {

			switch ( graphIndex ) {

				${ cases }
				default: {

					return false;

				}

			}

		}
	`;

}

// joins "wgslTagCode" snippets into one
function joinCode( codes ) {

	return wgslTagCode( [ '', ...codes.map( () => '\n' ) ], ...codes );

}
