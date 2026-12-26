import { FloatType, RedFormat, RGIntegerFormat, StorageBufferAttribute, UnsignedIntType } from 'three/webgpu';
import { globalId, storage, texture, textureStore, uniform } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { createOutputTarget, createSampleCountTarget } from './targets.js';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { SAMPLE_COUNT_MASK } from '../constants.js';
import { linearTextureLoadFn, linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// Averages the pixels baked for each vertex of a mesh, and writes the result to an attribute
export class VertexLightBakeKernel extends ComputeKernel {

	constructor() {

		// empty until "setPixels" is called
		const emptyRanges = new LinearDataTexture( new Uint32Array( 0 ), 2, RGIntegerFormat, UnsignedIntType );
		const emptyAreas = new LinearDataTexture( new Float32Array( 0 ), 1, RedFormat, FloatType );

		const params = {

			// the mesh's vertices in "pixelRanges"
			vertexStart: uniform( 0, 'uint' ),
			vertexCount: uniform( 0, 'uint' ),

			// the start and end of each vertex's pixels
			pixelRanges: texture( emptyRanges ),

			// the area of the triangle each pixel is on
			pixelAreas: texture( emptyAreas ),

			outputTarget: textureStore( createOutputTarget() ).toReadOnly(),
			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadOnly(),
			target: storage( new StorageBufferAttribute( 1, 4 ), 'vec4f' ),

			globalId: globalId,
		};

		const { pixelRanges, pixelAreas, outputTarget, sampleCountTarget, target } = params;
		const fn = wgslTagFn/* wgsl */`
			fn compute( vertexStart: u32, vertexCount: u32, globalId: vec3u ) -> void {

				let vertex = globalId.x;
				if ( vertex >= vertexCount ) {

					return;

				}

				let dims = textureDimensions( ${ outputTarget } );
				let range = ${ linearTextureLoadUintFn }( ${ pixelRanges }, vertexStart + vertex );
				var lightSum = vec3f( 0.0 );
				var weightSum = 0.0;
				for ( var i = range.x; i < range.y; i ++ ) {

					// the output's rows are flipped
					let pixel = vec2u( i % dims.x, i / dims.x );
					let texel = vec2u( pixel.x, dims.y - 1u - pixel.y );
					let light = vec3f(
						textureLoad( ${ outputTarget }, texel, 0 ).r,
						textureLoad( ${ outputTarget }, texel, 1 ).r,
						textureLoad( ${ outputTarget }, texel, 2 ).r,
					);

					let area = ${ linearTextureLoadFn }( ${ pixelAreas }, i ).r;
					let samples = textureLoad( ${ sampleCountTarget }, pixel ).r & ${ SAMPLE_COUNT_MASK }u;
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

	setPixels( ranges, areas ) {

		this._disposeTextures();
		this.pixelRanges = new LinearDataTexture( new Uint32Array( ranges ), 2, RGIntegerFormat, UnsignedIntType );
		this.pixelAreas = new LinearDataTexture( new Float32Array( areas ), 1, RedFormat, FloatType );

	}

	dispose() {

		super.dispose();
		this._disposeTextures();

	}

	_disposeTextures() {

		this.pixelRanges.dispose();
		this.pixelAreas.dispose();

	}

}
