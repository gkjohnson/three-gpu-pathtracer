import { FloatType, RedFormat, RedIntegerFormat, RGIntegerFormat, StorageBufferAttribute, UnsignedIntType } from 'three/webgpu';
import { globalId, storage, texture, textureStore, uniform } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { createOutputTarget, createSampleCountTarget } from './targets.js';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { SAMPLE_COUNT_MASK } from '../constants.js';
import { linearTextureLoadFn, linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// Writes the light at each vertex of a mesh, by averaging the triangle corners that touch it
export class VertexLightKernel extends ComputeKernel {

	constructor() {

		// empty until "setCorners" is called
		const emptyRanges = new LinearDataTexture( new Uint32Array( 0 ), 2, RGIntegerFormat, UnsignedIntType );
		const emptyPixels = new LinearDataTexture( new Uint32Array( 0 ), 1, RedIntegerFormat, UnsignedIntType );
		const emptyAreas = new LinearDataTexture( new Float32Array( 0 ), 1, RedFormat, FloatType );

		const params = {

			// the mesh's vertices in "cornerRanges"
			vertexStart: uniform( 0, 'uint' ),
			vertexCount: uniform( 0, 'uint' ),

			// where each vertex's corners start and end in the lists below
			cornerRanges: texture( emptyRanges ),

			// the pixel each corner is baked in, and the area of its triangle
			cornerPixels: texture( emptyPixels ),
			cornerAreas: texture( emptyAreas ),

			outputTarget: textureStore( createOutputTarget() ).toReadOnly(),
			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadOnly(),
			target: storage( new StorageBufferAttribute( 1, 4 ), 'vec4f' ),

			globalId: globalId,
		};

		const { cornerRanges, cornerPixels, cornerAreas, outputTarget, sampleCountTarget, target } = params;
		const fn = wgslTagFn/* wgsl */`
			fn compute( vertexStart: u32, vertexCount: u32, globalId: vec3u ) -> void {

				let vertex = globalId.x;
				if ( vertex >= vertexCount ) {

					return;

				}

				let dims = textureDimensions( ${ outputTarget } );
				let range = ${ linearTextureLoadUintFn }( ${ cornerRanges }, vertexStart + vertex );
				var lightSum = vec3f( 0.0 );
				var weightSum = 0.0;
				for ( var i = range.x; i < range.y; i ++ ) {

					let pixelIndex = ${ linearTextureLoadUintFn }( ${ cornerPixels }, i ).r;
					let area = ${ linearTextureLoadFn }( ${ cornerAreas }, i ).r;
					let pixel = vec2u( pixelIndex % dims.x, pixelIndex / dims.x );
					let samples = textureLoad( ${ sampleCountTarget }, pixel ).r & ${ SAMPLE_COUNT_MASK }u;

					// the output's rows are flipped
					let texel = vec2u( pixel.x, dims.y - 1u - pixel.y );
					let light = vec3f(
						textureLoad( ${ outputTarget }, texel, 0 ).r,
						textureLoad( ${ outputTarget }, texel, 1 ).r,
						textureLoad( ${ outputTarget }, texel, 2 ).r,
					);

					let weight = area * f32( samples );
					lightSum += weight * light;
					weightSum += weight;

				}

				if ( weightSum > 0.0 ) {

					${ target }[ vertex ] = vec4f( lightSum / weightSum, 1.0 );

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

	setCorners( ranges, pixels, areas ) {

		this.disposeCorners();
		this.cornerRanges = new LinearDataTexture( new Uint32Array( ranges ), 2, RGIntegerFormat, UnsignedIntType );
		this.cornerPixels = new LinearDataTexture( new Uint32Array( pixels ), 1, RedIntegerFormat, UnsignedIntType );
		this.cornerAreas = new LinearDataTexture( new Float32Array( areas ), 1, RedFormat, FloatType );

	}

	disposeCorners() {

		this.cornerRanges.dispose();
		this.cornerPixels.dispose();
		this.cornerAreas.dispose();

	}

	dispose() {

		super.dispose();
		this.disposeCorners();

	}

}
