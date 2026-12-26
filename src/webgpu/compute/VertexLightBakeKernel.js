import { FloatType, RedFormat, RGBAFormat, RGIntegerFormat, StorageBufferAttribute, UnsignedIntType } from 'three/webgpu';
import { globalId, storage, texture, uniform } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { linearTextureLoadFn, linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// Averages the pixels baked for each vertex of a mesh, and writes the result to an attribute
export class VertexLightBakeKernel extends ComputeKernel {

	constructor() {

		// empty until they're set
		const emptyRanges = new LinearDataTexture( new Uint32Array( 0 ), 2, RGIntegerFormat, UnsignedIntType );
		const emptyAreas = new LinearDataTexture( new Float32Array( 0 ), 1, RedFormat, FloatType );
		const emptyImage = new LinearDataTexture( new Float32Array( 0 ), 4, RGBAFormat, FloatType );

		const params = {

			// the mesh's vertices in "pixelRanges"
			vertexStart: uniform( 0, 'uint' ),
			vertexCount: uniform( 0, 'uint' ),

			// the start and end of each vertex's pixels
			pixelRanges: texture( emptyRanges ),

			// the area of the triangle each pixel is on
			pixelAreas: texture( emptyAreas ),

			// the path traced image, with an alpha of 0 at pixels without samples
			image: texture( emptyImage ),
			target: storage( new StorageBufferAttribute( 1, 4 ), 'vec4f' ),

			globalId: globalId,
		};

		const { pixelRanges, pixelAreas, image, target } = params;
		const fn = wgslTagFn/* wgsl */`
			fn compute( vertexStart: u32, vertexCount: u32, globalId: vec3u ) -> void {

				let vertex = globalId.x;
				if ( vertex >= vertexCount ) {

					return;

				}

				let dims = textureDimensions( ${ image } );
				let range = ${ linearTextureLoadUintFn }( ${ pixelRanges }, vertexStart + vertex );
				var lightSum = vec3f( 0.0 );
				var weightSum = 0.0;
				for ( var i = range.x; i < range.y; i ++ ) {

					// the image's rows are flipped
					let texel = vec2u( i % dims.x, dims.y - 1u - i / dims.x );
					let light = textureLoad( ${ image }, texel, 0 );
					let area = ${ linearTextureLoadFn }( ${ pixelAreas }, i ).r;
					let weight = area * light.a;
					lightSum += weight * light.rgb;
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
