import { wgslTagCode } from 'three-mesh-bvh/webgpu';

// code that's only included when "isUsed" returns true for the kernel's context
export const ifContext = isUsed => ( tokens, ...args ) => {

	const code = wgslTagCode( tokens, ...args );
	return builder => isUsed( builder.getContext() ) ? code : '';

};

// returns whether the shading model uses any of the features. The context needs the shading model
export const isFeatureUsed = ( ...features ) => ( { shadingModel } ) => features.some( feature => shadingModel.features.isUsed( feature ) );

// returns whether paths can be inside a medium: an absorbing, fog or subsurface volume
export const isMediumUsed = isFeatureUsed( 'TRANSMISSION', 'FOG', 'SUBSURFACE' );

// returns whether there's a light cache
export const isLightCacheUsed = ( { lightCache } ) => lightCache !== null;

// kernel code that's only compiled in when the shading model uses the feature, like the WebGL "FEATURE_*" defines,
// e.g. ${ ifFeature( 'FOG' )/* wgsl */`if ( materialMedium.fogVolume ) { ... }` }. The kernel context needs the shading model
export const ifFeature = feature => ifContext( isFeatureUsed( feature ) );

// code that's only included when paths can be inside a medium
export const ifMedium = ifContext( isMediumUsed );

// code that's only included with a light cache
export const ifLightCache = ifContext( isLightCacheUsed );
