import { MeshBasicNodeMaterial, NoToneMapping } from 'three/webgpu';
import { uv, varying, texture, vec4, toneMapping, uniform, wgslFn, Fn, materialOpacity } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { createOutputTarget, createSampleCountTarget } from '../compute/targets.js';
import { SAMPLE_ACTIVE_FLAG } from '../constants.js';

// the coverage below which a cross faded pixel is treated as empty
const COVERAGE_EPSILON = 1e-6;

// the color at a texel of the path tracer's output target, which stores a channel per layer. It's sampled rather than
// bound as a storage texture since Firefox doesn't accept storage textures as function arguments
const loadArrayTexelFn = wgslFn( /* wgsl */`
	fn loadArrayTexel( tex: texture_2d_array<f32>, pixel: vec2u ) -> vec4f {

		return vec4f(
			textureLoad( tex, pixel, 0, 0 ).r,
			textureLoad( tex, pixel, 1, 0 ).r,
			textureLoad( tex, pixel, 2, 0 ).r,
			textureLoad( tex, pixel, 3, 0 ).r,
		);

	}
` );

// the color at a texel of an RGBA texture, such as the denoised or upscaled result
const loadTexelFn = wgslFn( /* wgsl */`
	fn loadTexel( tex: texture_2d<f32>, pixel: vec2u ) -> vec4f {

		return textureLoad( tex, pixel, 0 );

	}
` );

// TODO: we could fall back to hardware-based filtering if available but it has to be specifically
// requested and available on the renderer which we don't have access to immediately. It's possible this
// can be detected during build time via a custom node to adjust the sample approach used?
function createSampleTexelFn( name, textureType, loadFn ) {

	return wgslTagFn/* wgsl */`
		fn ${ name }( tex: ${ textureType }, coord: vec2f, nearest: u32 ) -> vec4f {

			// Manual bilinear filtering using textureLoad to support filterable float32 textures
			// on all devices
			let size = vec2f( textureDimensions( tex ) );

			// the path tracer stores its color rows top down
			let texelCoord = vec2f( coord.x, 1.0 - coord.y ) * size;
			if ( nearest != 0u ) {

				return ${ loadFn }( tex, vec2u( clamp( vec2i( floor( texelCoord ) ), vec2i( 0 ), vec2i( size ) - 1 ) ) );

			}

			let pxCoord = texelCoord - 0.5;
			let px = vec2i( floor( pxCoord ) );
			let fr = fract( pxCoord );

			// get the four sibling samples
			let s00 = ${ loadFn }( tex, vec2u( clamp( px,                 vec2i( 0 ), vec2i( size ) - 1 ) ) );
			let s10 = ${ loadFn }( tex, vec2u( clamp( px + vec2i( 1, 0 ), vec2i( 0 ), vec2i( size ) - 1 ) ) );
			let s01 = ${ loadFn }( tex, vec2u( clamp( px + vec2i( 0, 1 ), vec2i( 0 ), vec2i( size ) - 1 ) ) );
			let s11 = ${ loadFn }( tex, vec2u( clamp( px + vec2i( 1, 1 ), vec2i( 0 ), vec2i( size ) - 1 ) ) );

			// interpolate on the x axis
			let y0 = mix( s00, s10, fr.x );
			let y1 = mix( s01, s11, fr.x );

			// then y
			return mix( y0, y1, fr.y );

		}
	`;

}

const sampleArrayTexelFn = createSampleTexelFn( 'sampleArrayTexel', 'texture_2d_array<f32>', loadArrayTexelFn );
const sampleTexelFn = createSampleTexelFn( 'sampleTexel', 'texture_2d<f32>', loadTexelFn );

// keeps half float targets from overflowing to inf, and optionally clamps negative values. A "maxValue" of 0 disables
// the upper clamp
const clampColorFn = wgslFn( /* wgsl */`
	fn clampColor( color: vec4f, maxValue: f32, clampNegative: u32 ) -> vec4f {

		var result = color;
		if ( maxValue > 0.0 ) {

			result = min( result, vec4f( maxValue ) );

		}

		if ( clampNegative != 0u ) {

			result = max( result, vec4f( 0.0 ) );

		}

		return result;

	}
` );

// Material to apply tone mapping _before_ applying alpha blending
export class RenderToScreenNodeMaterial extends MeshBasicNodeMaterial {

	get texture() {

		return this._texNode.value;

	}

	set texture( v ) {

		// the output target and RGBA textures are read differently, so switching between them rebuilds
		if ( Boolean( v.isArrayTexture ) !== Boolean( this.texture.isArrayTexture ) ) {

			this.needsUpdate = true;

		}

		this._texNode.value = v;

	}

	get fromTexture() {

		return this._fromTexNode.value;

	}

	set fromTexture( v ) {

		this._fromTexNode.value = v;

	}

	get sampleCountTexture() {

		return this._sampleCountTexNode.value;

	}

	set sampleCountTexture( v ) {

		this._sampleCountTexNode.value = v;

	}

	get toneMapping() {

		return this._toneMapping.toneMapping;

	}

	set toneMapping( v ) {

		this._toneMapping.setToneMapping( v );

	}

	get transition() {

		return this._transitionUniform.value;

	}

	set transition( v ) {

		this._transitionUniform.value = v;

	}

	get nearest() {

		return this._nearestUniform.value === 1;

	}

	set nearest( v ) {

		this._nearestUniform.value = v ? 1 : 0;

	}

	get showPreview() {

		return this._showPreviewUniform.value === 1;

	}

	set showPreview( v ) {

		this._showPreviewUniform.value = v ? 1 : 0;

	}

	// TODO: three only notices a blending change when the material version changes, which makes every render object
	// using the material recheck it. Three should detect the change itself
	get blending() {

		return this._blending;

	}

	set blending( v ) {

		if ( this._blending !== v ) {

			this._blending = v;
			this.needsUpdate = true;

		}

	}

	get maxValue() {

		return this._maxValueUniform.value;

	}

	set maxValue( v ) {

		this._maxValueUniform.value = v;

	}

	get clampNegative() {

		return this._clampNegativeUniform.value === 1;

	}

	set clampNegative( v ) {

		this._clampNegativeUniform.value = v ? 1 : 0;

	}

	get exposure() {

		return this._toneMapping.exposureNode.value;

	}

	set exposure( v ) {

		this._toneMapping.exposureNode.value = v;

	}

	customProgramCacheKey() {

		return super.customProgramCacheKey() + ( this.texture.isArrayTexture ? '-output' : '-rgba' );

	}

	constructor( params ) {

		super();

		const texNode = texture( createOutputTarget() );
		this._texNode = texNode;

		const fromTexNode = texture( createOutputTarget() );
		this._fromTexNode = fromTexNode;

		// the render's samples per pixel, which tell the pixels it has reached
		const sampleCountTexNode = texture( createSampleCountTarget() );
		this._sampleCountTexNode = sampleCountTexNode;

		const texUV = varying( uv() );

		const transitionUniform = uniform( 1.0 );
		this._transitionUniform = transitionUniform;

		// whether the textures are read without interpolation
		const nearestUniform = uniform( 0, 'uint' );
		this._nearestUniform = nearestUniform;

		const showPreviewUniform = uniform( 0, 'uint' );
		this._showPreviewUniform = showPreviewUniform;

		const maxValueUniform = uniform( 0 );
		this._maxValueUniform = maxValueUniform;

		const clampNegativeUniform = uniform( 0, 'uint' );
		this._clampNegativeUniform = clampNegativeUniform;

		// sampled for the kind of texture set when the shader builds
		const sampleColor = Fn( () => {

			return this.texture.isArrayTexture
				? sampleArrayTexelFn( texNode, texUV, nearestUniform )
				: sampleTexelFn( texNode, texUV, nearestUniform );

		} );

		// the render cross faded with the preview as they'd each be drawn, their colors weighted by their coverage. The
		// preview shows alone in the pixels the render hasn't sampled yet
		// NOTE: varyings cannot be referenced directly and must be passed as arguments
		const getFadedColorFn = wgslTagFn/* wgsl */`
			fn fade( color: vec4f, uv: vec2f ) -> vec4f {

				if ( ${ showPreviewUniform } == 0u ) {

					return color;

				}

				let preview = ${ sampleArrayTexelFn }( ${ fromTexNode }, uv, ${ nearestUniform } );

				// the sample count of the pixel under this uv. The path tracer stores its rows top down
				let countSize = textureDimensions( ${ sampleCountTexNode } );
				let topDownUv = vec2f( uv.x, 1.0 - uv.y );
				let lastPixel = countSize - 1u;
				let pixel = min( vec2u( topDownUv * vec2f( countSize ) ), lastPixel );
				let samples = textureLoad( ${ sampleCountTexNode }, pixel, 0 ).r & ~${ SAMPLE_ACTIVE_FLAG }u;

				// the preview alone until the render has a sample here
				let hasSamples = samples > 0u;
				let weight = select( 0.0, ${ transitionUniform }, hasSamples );

				// mix the two as they'd be drawn, each color weighted by its coverage
				let alpha = mix( preview.a, color.a, weight );
				let previewDrawn = preview.rgb * preview.a;
				let colorDrawn = color.rgb * color.a;
				let drawn = mix( previewDrawn, colorDrawn, weight );

				// back to a color the blend multiplies by alpha, none where nothing is covered
				let isCovered = alpha > ${ COVERAGE_EPSILON };
				let rgb = select( vec3f( 0.0 ), drawn / alpha, isCovered );
				return vec4f( rgb, alpha );

			}
		`;

		const toneMappingNode = toneMapping( NoToneMapping, 1.0, getFadedColorFn( sampleColor(), texUV ) );
		this._toneMapping = toneMappingNode;

		// apply alpha _after_ applying tone mapping
		// NOTE: alpha is being multiplied twice here to accommodate some odd blending in three.js
		// See mrdoob/three.js#33104. It's possible this should be removed or rethought once fixed.
		this.transparent = true;
		this.colorNode = clampColorFn( vec4( toneMappingNode.rgb, toneMappingNode.a ), maxValueUniform, clampNegativeUniform );

		// written as the output so three.js doesn't clamp negative values to zero
		this.outputNode = vec4( this.colorNode.rgb, this.colorNode.a.mul( materialOpacity ) );

		this.setValues( params );

	}

}
