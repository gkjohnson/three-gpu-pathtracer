import { VaryingNode } from 'three/webgpu';

// Patches of three.js functions the material graphs need, each a copy of the original with the fix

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
