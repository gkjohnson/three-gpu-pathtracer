import { wgslTagCode } from 'three-mesh-bvh/webgpu';

// code that's only included when "isUsed" returns true for the kernel's context
export const ifContext = isUsed => ( tokens, ...args ) => {

	const code = wgslTagCode( tokens, ...args );
	return builder => isUsed( builder.getContext() ) ? code : '';

};

// kernel code that's only compiled in when the shading model uses the feature, like the WebGL "FEATURE_*" defines,
// e.g. ${ ifFeature( 'FOG' )/* wgsl */`if ( materialMedium.fogVolume ) { ... }` }. The kernel context needs the shading model
export const ifFeature = feature => ifContext( ( { shadingModel } ) => shadingModel.features.isUsed( feature ) );

// returns whether paths can be inside a medium: an absorbing, fog or subsurface volume
export const isMediumUsed = ( { shadingModel } ) => {

	const { features } = shadingModel;
	return features.isUsed( 'TRANSMISSION' ) || features.isUsed( 'FOG' ) || features.isUsed( 'SUBSURFACE' );

};

// code that's only included when paths can be inside a medium
export const ifMedium = ifContext( isMediumUsed );

// code that's only included with a light cache
export const ifLightCache = ifContext( ( { lightCache } ) => lightCache !== null );

// code that's only included for cameras with or without a "surfaceFn"
export const ifCameraSurface = ifContext( ( { camera } ) => camera.getCameraSurface !== null );
export const ifNotCameraSurface = ifContext( ( { camera } ) => camera.getCameraSurface === null );
