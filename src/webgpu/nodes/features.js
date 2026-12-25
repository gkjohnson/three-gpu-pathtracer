import { wgslTagCode } from 'three-mesh-bvh/webgpu';

// code that's only included when "isUsed" returns true for the kernel's context
export const ifContext = isUsed => ( tokens, ...args ) => {

	const code = wgslTagCode( tokens, ...args );
	return builder => isUsed( builder.getContext() ) ? code : '';

};

// kernel code that's only compiled in when the shading model uses the feature, like the WebGL "FEATURE_*" defines,
// e.g. ${ ifFeature( 'FOG' )/* wgsl */`if ( materialMedium.fogVolume ) { ... }` }. The kernel context needs the shading model
export const ifFeature = feature => ifContext( ( { shadingModel } ) => shadingModel.features.isUsed( feature ) );

// code that's only included for cameras that give the first surface, or for cameras whose rays are traced to it
export const ifCameraSurface = ifContext( ( { bvhData } ) => bvhData.hasCameraSurface );
export const ifCameraRay = ifContext( ( { bvhData } ) => ! bvhData.hasCameraSurface );
