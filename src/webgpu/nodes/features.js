import { wgslTagCode } from 'three-mesh-bvh/webgpu';

// whether the kernel uses a feature: the shading model reports the materials' and the bvh data the scene objects', like "MOTION"
const isFeatureUsed = ( builder, feature ) => {

	const { shadingModel, bvhData } = builder.getContext();
	return Boolean( shadingModel?.features.isUsed( feature ) || bvhData?.features?.isUsed( feature ) );

};

// kernel code that's only compiled in when the shading model uses the feature, like the WebGL "FEATURE_*" defines,
// e.g. ${ ifFeature( 'FOG' )/* wgsl */`if ( materialMedium.fogVolume ) { ... }` }. The kernel context needs the shading model
export const ifFeature = feature => ( tokens, ...args ) => {

	const code = wgslTagCode( tokens, ...args );
	return builder => isFeatureUsed( builder, feature ) ? code : '';

};

// picks between two pieces of kernel code by whether the feature is used, so the kernels without it stay as they were
export const selectFeature = ( feature, code, fallback ) => builder => isFeatureUsed( builder, feature ) ? code : fallback;
