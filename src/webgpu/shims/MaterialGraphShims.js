import { VaryingNode } from 'three/webgpu';
import { WGSLTagFnNode } from 'three-mesh-bvh/webgpu';

// Patches of three.js and three-mesh-bvh functions the material graphs need, each a copy of the original with the fix

// TODO: remove once three.js evaluates varyings in compute itself (three.js #35735). Three's "VaryingNode.setup", also
// evaluating varyings directly in the compute stage, which has no vertex stage
VaryingNode.prototype.setup = function ( builder ) {

	// the context can evaluate varyings directly in the fragment stage, e.g. if the surface is reconstructed per fragment.
	// indices and attributes create their own varyings in the fragment stage, so their varyings are kept unless the
	// context provides the attribute. Compute has no vertex stage, so varyings are always evaluated directly there,
	// where indices are read directly too. The WebGL fallback runs compute as a vertex shader, where varyings stay varyings

	const isCompute = builder.shaderStage === 'compute' && builder.renderer.backend.isWebGLBackend !== true;

	if ( isCompute || ( builder.context.inlineVaryings === true && builder.shaderStage === 'fragment' ) ) {

		let node = this.node;

		while ( node.isSubBuildNode === true ) node = node.node;

		if ( ( isCompute || node.isIndexNode !== true ) && ( node.isAttributeNode !== true || node.getContextAttribute( builder ) ) ) return this.node;

	}

	this.setupVarying( builder );

	builder.flowNodeFromShaderStage( 'vertex', this.node );

};

// TODO: remove once three-mesh-bvh's "WGSLTagFnNode.getNodeFunction" works before setup (three-mesh-bvh #1030).
// three-mesh-bvh's "getNodeFunction", setting up the node first when three reads a call's type before it's set up.
// Versions with the fix no longer set "_normalizedArgs", so their own function runs
const { getNodeFunction } = WGSLTagFnNode.prototype;
WGSLTagFnNode.prototype.getNodeFunction = function ( builder ) {

	if ( this._normalizedArgs === undefined ) this.setup( builder );
	if ( this._normalizedArgs === undefined ) return getNodeFunction.call( this, builder );

	const { tokens, _normalizedArgs } = this;
	const nodeData = builder.getDataFromNode( this );
	let nodeFunction = nodeData.nodeFunction;
	if ( nodeFunction === undefined ) {

		// reconstruct the full code with known names for struct args
		// and dummy identifiers for everything else
		let fullCode = '';
		for ( let i = 0, l = tokens.length; i < l; i ++ ) {

			fullCode += tokens[ i ];

			if ( i < _normalizedArgs.length ) {

				const arg = _normalizedArgs[ i ];
				if ( Array.isArray( arg ) ) {

					// include array — no text output

				} else if ( typeof arg === 'string' || typeof arg === 'number' ) {

					// literals
					fullCode += String( arg );

				} else if ( arg.isStructLayoutNode ) {

					// struct type node
					fullCode += arg.getNodeType( builder );

				} else if ( arg.isStruct ) {

					// struct
					fullCode += arg.layout.getNodeType( builder );

				} else {

					fullCode += '_arg' + i;

				}

			}

		}

		// remove comments
		fullCode = fullCode.replace( /\/\/.*[\n\r]/g, '' );

		// parse it so we have the signature defined - we will define the body content after
		nodeFunction = builder.parser.parseFunction( fullCode );
		nodeData.nodeFunction = nodeFunction;

	}

	return nodeFunction;

};
