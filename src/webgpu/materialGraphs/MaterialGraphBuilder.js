import { BufferAttribute, BufferGeometry, Node, PerspectiveCamera, WGSLNodeBuilder } from 'three/webgpu';
import {
	overrideNodes, expression, convert, float, mat3, vec3, vec4, frontFacing, positionViewDirection, normalFlat,
	modelWorldMatrix, modelWorldMatrixInverse, modelNormalMatrix, modelPosition, modelScale, modelDirection, modelViewPosition,
	cameraViewMatrix, cameraWorldMatrix, cameraNormalMatrix, cameraPosition, cameraProjectionMatrix,
	cameraProjectionMatrixInverse, cameraNear, cameraFar,
} from 'three/tsl';
import { wgslTagFn, wgslTagCode, contextProxy, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { getBasisFromNormalFunc } from '../nodes/utils.wgsl.js';
import { hitRecordStruct } from '../nodes/structs.wgsl.js';
import { selectFeature } from '../nodes/features.js';
import '../shims/MaterialGraphShims.js';

const attributesStruct = /* @__PURE__ */ contextProxy( 'bvhData.structs.attributes' );
const surfaceRecordStruct = /* @__PURE__ */ contextProxy( 'shadingModel.structs.surfaceRecord' );
const objectsStorage = /* @__PURE__ */ contextProxy( 'bvhData.storage.objects' );
const getVertex = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getVertex' );
const getUvFromChannel = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getUvFromChannel' );
const getColor = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getColor' );
const getObjectRecord = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getObjectRecord' );

// the hit's object, with its matrices at the path's time once objects move
const hitObjectRecord = /* @__PURE__ */ selectFeature(
	'MOTION',
	wgslTagCode/* wgsl */`${ getObjectRecord }( u32( hit.objectIndex ) )`,
	wgslTagCode/* wgsl */`&${ objectsStorage }[ hit.objectIndex ]`,
);

// the hit being shaded, which the overrides below read so they work in any function a graph builds into, the surface
// record the graphs write, which later graphs read as three.js' material properties, and whether a graph discarded the
// point
// TODO: use "toVar" nodes for these, which three declares as private globals, like "bvh_objectIndex" in
// PathtracerBVHComputeData, instead of hard coded names
export const graphGlobals = wgslTagCode/* wgsl */`
	var<private> graphHit: ${ hitRecordStruct };
	var<private> graphVertexData: ${ attributesStruct };
	var<private> graphMatrixWorld: mat4x4f;
	var<private> graphMatrixWorldInverse: mat4x4f;
	var<private> graphAttributesOffset: u32;
	var<private> graphView: vec3f;
	var<private> graphSurf: ${ surfaceRecordStruct };
	var<private> graphDiscarded: bool;
`;

// sets the hit and surface record the graphs read
export const setMaterialGraphHitFn = wgslTagFn/* wgsl */`
	fn setMaterialGraphHit( hit: ${ hitRecordStruct }, vertexData: ${ attributesStruct }, view: vec3f, surf: ${ surfaceRecordStruct } ) -> void {

		${ [ graphGlobals ] }
		let objectInfo = ${ hitObjectRecord };
		graphHit = hit;
		graphVertexData = vertexData;
		graphMatrixWorld = objectInfo.matrixWorld;
		graphMatrixWorldInverse = objectInfo.inverseMatrixWorld;
		graphAttributesOffset = objectInfo.attributesOffset;
		graphView = view;
		graphSurf = surf;
		graphDiscarded = false;

	}
`;

// replaces the surface record "surf" in a shading model's WGSL with the graphs' record
// TODO: have shading models write their reads and writes as functions of the record's name instead
export const toGraphRecord = wgsl => wgsl.replace( /\bsurf\b/g, 'graphSurf' );

// the hit's attributes in local space, computed when a graph reads them
const getGraphPosition = wgslTagFn/* wgsl */`
	fn getGraphPosition() -> vec3f {

		${ [ graphGlobals ] }
		return ( graphMatrixWorldInverse * vec4f( graphVertexData.position.xyz, 1.0 ) ).xyz;

	}
`;

const getGraphNormal = wgslTagFn/* wgsl */`
	fn getGraphNormal() -> vec3f {

		${ [ graphGlobals ] }
		return normalize( ( transpose( graphMatrixWorld ) * vec4f( graphVertexData.normal.xyz, 0.0 ) ).xyz );

	}
`;

const getGraphUv = wgslTagFn/* wgsl */`
	fn getGraphUv() -> vec2f {

		${ [ graphGlobals ] }
		return ${ getUvFromChannel }( graphVertexData, 0 );

	}
`;

const getGraphUv1 = wgslTagFn/* wgsl */`
	fn getGraphUv1() -> vec2f {

		${ [ graphGlobals ] }
		return ${ getUvFromChannel }( graphVertexData, 1 << 22 );

	}
`;

const getGraphColor = wgslTagFn/* wgsl */`
	fn getGraphColor() -> vec4f {

		${ [ graphGlobals ] }
		return ${ getColor }( graphVertexData );

	}
`;

// the vertex tangent, or one derived from the triangle's uvs when missing
const getGraphTangent = wgslTagFn/* wgsl */`
	fn getGraphTangent() -> vec4f {

		${ [ graphGlobals ] }
		let normal = ${ getGraphNormal }();
		let vertexTangent = vec4f( ( graphMatrixWorldInverse * vec4f( graphVertexData.tangent.xyz, 0.0 ) ).xyz, graphVertexData.tangent.w );
		if ( length( vertexTangent.xyz ) > 0.0 && vertexTangent.w != 0.0 ) {

			return vertexTangent;

		}

		let indices = graphHit.indices;
		let v0 = ${ getVertex }( indices.x, graphAttributesOffset );
		let v1 = ${ getVertex }( indices.y, graphAttributesOffset );
		let v2 = ${ getVertex }( indices.z, graphAttributesOffset );
		let edge1 = v1.position.xyz - v0.position.xyz;
		let edge2 = v2.position.xyz - v0.position.xyz;
		let uvEdge1 = ${ getUvFromChannel }( v1, 0 ) - ${ getUvFromChannel }( v0, 0 );
		let uvEdge2 = ${ getUvFromChannel }( v2, 0 ) - ${ getUvFromChannel }( v0, 0 );
		let uvDet = uvEdge1.x * uvEdge2.y - uvEdge2.x * uvEdge1.y;
		let du = ( edge1 * uvEdge2.y - edge2 * uvEdge1.y ) / select( 1.0, uvDet, uvDet != 0.0 );
		let dv = ( edge2 * uvEdge1.x - edge1 * uvEdge2.x ) / select( 1.0, uvDet, uvDet != 0.0 );
		let tangent = du - normal * dot( normal, du );
		if ( uvDet == 0.0 || length( tangent ) == 0.0 ) {

			return vec4f( ${ getBasisFromNormalFunc }( normal )[ 0 ], 1.0 );

		}

		return vec4f( normalize( tangent ), select( - 1.0, 1.0, dot( cross( normal, tangent ), dv ) >= 0.0 ) );

	}
`;

// Returns the WGSL function evaluating "node", one graph of "material", as "type". The textures it samples are added to
// "materialGraphs"
export function getMaterialGraphFn( name, material, node, type, materialGraphs ) {

	return wgslTagFn/* wgsl */`
		fn ${ name }() -> ${ builder => builder.getType( type ) } {

			${ [ graphGlobals ] }
			${ new MaterialGraphBodyNode( material, node, type, materialGraphs ) }

		}
	`;

}

// whether a texture the graphs sample comes from the texture atlas, like the materials' maps. Others, like 3D, cube,
// array and depth textures, are sampled directly
function isSampledFromAtlas( texture ) {

	return Boolean( texture && texture.isTexture ) &&
		! texture.isCubeTexture &&
		! texture.isData3DTexture &&
		! texture.isDataArrayTexture &&
		! texture.isArrayTexture &&
		! texture.isDepthTexture &&
		! texture.isStorageTexture;

}

// The body of a graph's function, built with "MaterialGraphBuilder" when the kernel builds
class MaterialGraphBodyNode extends Node {

	constructor( material, node, type, materialGraphs ) {

		super();
		this.material = material;
		this.graphType = type;
		this.materialGraphs = materialGraphs;

		// private so the kernel doesn't build it as a child node
		this._graphNode = node;

	}

	build( builder ) {

		return new MaterialGraphBuilder( builder, this.material, this.materialGraphs ).buildGraph( this._graphNode, this.graphType );

	}

}

// Builds a material graph as three.js builds a material's shader. Bindings and helper functions are declared in the
// kernel's builder
class MaterialGraphBuilder extends WGSLNodeBuilder {

	constructor( kernelBuilder, material, materialGraphs ) {

		super( kernelBuilder.object, kernelBuilder.renderer );
		this.kernelBuilder = kernelBuilder;
		this.material = material;
		this.materialGraphs = materialGraphs;

		// stand-ins three.js reads while building, with the attributes the hit provides
		// TODO: build the geometry and the "getAttribute" hook from the bvh data's attributes struct, so they always
		// match and cover every uv channel (uv2 and up) and any custom attributes once they're packed
		this.camera = new PerspectiveCamera();
		this.geometry = new BufferGeometry();
		Object.entries( { position: 3, normal: 3, tangent: 4, uv: 2, uv1: 2, color: 4 } ).forEach( ( [ name, itemSize ] ) => {

			this.geometry.setAttribute( name, new BufferAttribute( new Float32Array( itemSize ), itemSize ) );

		} );

		this.setShaderStage( 'compute' );

	}

	getUniformFromNode( node, type, shaderStage, name = null ) {

		// the graphs' atlas textures are sampled through their descriptor, so their bindings stay in this builder, unused.
		// The atlas and its texture info, which the samples read, are internal textures bound in the kernel
		const { kernelBuilder } = this;
		const { textureAtlas } = kernelBuilder.getContext().shadingModel;
		const isPathTracerAtlas = node.value === textureAtlas.texture || node.value === textureAtlas.textureInfo;
		if ( node.isTextureNode && ! isPathTracerAtlas && isSampledFromAtlas( node.value ) ) {

			return super.getUniformFromNode( node, type, shaderStage, name );

		}

		return kernelBuilder.getUniformFromNode( node, type, kernelBuilder.shaderStage, name );

	}

	// atlas textures sample the atlas at the texture node's uv, which has the texture's transform applied, with the
	// descriptor in the texture's uniform. This also finds the textures TSL functions create while building
	generateTexture( texture, textureProperty, uvSnippet, ...args ) {

		if ( ! isSampledFromAtlas( texture ) ) {

			return super.generateTexture( texture, textureProperty, uvSnippet, ...args );

		}

		// TODO: the shading model's "sampleTexel" and atlas could be passed in with the material graphs rather than read
		// from the kernel's context, here and in "getUniformFromNode"
		const { shadingModel } = this.kernelBuilder.getContext();
		const descriptorUniform = this.materialGraphs.getDescriptorUniform( texture );
		return shadingModel.fns.sampleTexel( expression( uvSnippet, 'vec2' ), descriptorUniform, float( 0 ) ).build( this, 'vec4' );

	}

	generateTextureLevel( texture, textureProperty, uvSnippet, ...args ) {

		return isSampledFromAtlas( texture ) ?
			this.generateTexture( texture, textureProperty, uvSnippet ) :
			super.generateTextureLevel( texture, textureProperty, uvSnippet, ...args );

	}

	generateTextureBias( texture, textureProperty, uvSnippet, ...args ) {

		return isSampledFromAtlas( texture ) ?
			this.generateTexture( texture, textureProperty, uvSnippet ) :
			super.generateTextureBias( texture, textureProperty, uvSnippet, ...args );

	}

	generateTextureGrad( texture, textureProperty, uvSnippet, ...args ) {

		return isSampledFromAtlas( texture ) ?
			this.generateTexture( texture, textureProperty, uvSnippet ) :
			super.generateTextureGrad( texture, textureProperty, uvSnippet, ...args );

	}

	getCodeFromNode( node, type ) {

		const { kernelBuilder } = this;
		return kernelBuilder.getCodeFromNode( node, type, kernelBuilder.shaderStage );

	}

	getStructTypeFromNode( node, membersLayout, name = null ) {

		const { kernelBuilder } = this;
		return kernelBuilder.getStructTypeFromNode( node, membersLayout, name, kernelBuilder.shaderStage );

	}

	// equal nodes the kernel has built, such as functions, are shared so they're declared once
	getNodeFromHash( hash ) {

		return this.kernelBuilder.getNodeFromHash( hash ) ?? super.getNodeFromHash( hash );

	}

	// compute shaders can't discard, so three.js' "Discard" flags the point instead
	addLineFlowCode( code, node ) {

		return super.addLineFlowCode( code === 'discard' ? 'graphDiscarded = true' : code, node );

	}

	// returns the body of a function returning "node", reading the hit from the globals
	buildGraph( node, type ) {

		const { kernelBuilder, material } = this;
		const { camera, shadingModel } = kernelBuilder.getContext();
		const attributes = {
			position: getGraphPosition().toVar(),
			normal: getGraphNormal().toVar(),
			tangent: getGraphTangent().toVar(),
			uv: getGraphUv(),
			uv1: getGraphUv1(),
			color: getGraphColor(),
		};

		// replace the object, camera and rasterizer values with the hit's
		const matrixWorld = expression( 'graphMatrixWorld', 'mat4' );
		const matrixWorldInverse = expression( 'graphMatrixWorldInverse', 'mat4' );
		const { viewMatrix } = camera;
		const objectPosition = matrixWorld.element( 3 ).xyz;

		const overrides = [

			// the material properties later graphs read, from the record the graphs write
			...shadingModel.materialGraphProperties.map( ( { node, type, read } ) => {

				return [ node, expression( toGraphRecord( read ), type ) ];

			} ),

			// the camera and object
			[ cameraViewMatrix, viewMatrix ],
			[ cameraWorldMatrix, camera.worldMatrix ],
			[ cameraNormalMatrix, camera.normalMatrix ],
			[ cameraPosition, camera.position ],
			[ cameraProjectionMatrix, camera.projectionMatrix ],
			[ cameraProjectionMatrixInverse, camera.projectionMatrixInverse ],
			[ cameraNear, camera.near ],
			[ cameraFar, camera.far ],
			[ modelWorldMatrix, matrixWorld ],
			[ modelWorldMatrixInverse, matrixWorldInverse ],
			[ modelNormalMatrix, mat3( matrixWorldInverse ).transpose() ],
			[ modelPosition, objectPosition ],
			[ modelScale, vec3( matrixWorld.element( 0 ).xyz.length(), matrixWorld.element( 1 ).xyz.length(), matrixWorld.element( 2 ).xyz.length() ) ],
			[ modelDirection, matrixWorld.element( 2 ).xyz.normalize() ],
			[ modelViewPosition, viewMatrix.mul( vec4( objectPosition, 1 ) ).xyz ],
			[ frontFacing, expression( 'graphHit.side == 1.0', 'bool' ) ],
			[ normalFlat, expression( 'graphHit.normal', 'vec3' ).transformDirection( viewMatrix ) ],

			// the ray direction, which is only toward the camera for camera rays
			[ positionViewDirection, expression( 'graphView', 'vec3' ).transformDirection( viewMatrix ) ],
		];

		this.context = {
			...kernelBuilder.getContext(),
			getAttribute: name => attributes[ name ] ?? null,
			setupNormal: () => expression( 'graphSurf.normal', 'vec3' ).transformDirection( viewMatrix ),
			// TODO: move this out of the graph builder, into the shading model, since the clearcoat normal is GLTF specific
			setupClearcoatNormal: () => expression( 'graphSurf.clearcoatNormal', 'vec3' ).transformDirection( viewMatrix ),
			setupPositionView: () => material.setupPositionView( this ),
		};

		const value = overrideNodes( overrides, convert( node, type ) );
		const flow = this.flowStagesNode( value, type );

		// the kernel updates per frame nodes
		this.nodes.forEach( node => kernelBuilder.addNode( node ) );
		this.sequentialNodes.forEach( node => kernelBuilder.addSequentialNode( node ) );

		return `${ flow.vars }\n${ flow.code }\n\treturn ${ flow.result };`;

	}

}
