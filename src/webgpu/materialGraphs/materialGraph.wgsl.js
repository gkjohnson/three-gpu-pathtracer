import { wgslTagFn, wgslTagCode, contextProxy } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';
import { getMaterialGraphFn, setMaterialGraphHitFn, graphGlobals } from './MaterialGraphBuilder.js';

const attributesStruct = /* @__PURE__ */ contextProxy( 'bvhData.structs.attributes' );
const surfaceRecordStruct = /* @__PURE__ */ contextProxy( 'shadingModel.structs.surfaceRecord' );
const objectsStorage = /* @__PURE__ */ contextProxy( 'bvhData.storage.objects' );
const materialsStorage = /* @__PURE__ */ contextProxy( 'shadingModel.storage.materials' );

// Returns the function running the graphs of the hit's material, writing their outputs to "surf". Returns whether a
// graph discarded the point
// TODO: add the ray state, like the pixel and bounce, to the graph globals for the graphs that read them
export function getEvaluateMaterialGraphFn( graphs ) {

	// a switch case per material, setting each field it has a graph for
	const cases = graphs.map( ( { material, outputs }, index ) => {

		const assignments = outputs.map( ( { field, type, node } ) => {

			const graphFn = getMaterialGraphFn( `materialGraph${ index }_${ field }`, material, node, type );
			return wgslTagCode/* wgsl */`surf.${ field } = ${ graphFn }();`;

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
		) -> bool {

			${ [ graphGlobals ] }
			${ setMaterialGraphHitFn }( hit, vertexData, view, surf.normal );

			let materialIndex = ${ objectsStorage }[ hit.objectIndex ].materialIndex;
			switch ( ${ materialsStorage }[ materialIndex ].graphIndex ) {

				${ joinCode( cases ) }
				default: {}

			}

			return graphDiscarded;

		}
	`;

}

// joins "wgslTagCode" snippets into one
function joinCode( codes ) {

	return wgslTagCode( [ '', ...codes.map( () => '\n' ) ], ...codes );

}
