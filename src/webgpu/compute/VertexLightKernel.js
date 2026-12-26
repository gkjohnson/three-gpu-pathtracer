import { RGIntegerFormat, StorageBufferAttribute, UnsignedIntType } from 'three/webgpu';
import { globalId, storage, texture, textureStore, uniform } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { createOutputTarget, createSampleCountTarget } from './targets.js';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { SAMPLE_COUNT_MASK } from '../constants.js';
import { linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

const createUint2Node = () => texture( new LinearDataTexture( new Uint32Array( 2 ), 2, RGIntegerFormat, UnsignedIntType ) );

// Writes the light at each vertex of a mesh, by averaging the triangle corners that touch it
export class VertexLightKernel extends ComputeKernel {

	constructor() {

		const params = {

			// the mesh's vertices in "cornerRanges"
			vertexStart: uniform( 0, 'uint' ),
			vertexCount: uniform( 0, 'uint' ),

			// where each vertex's corners start and end in "corners"
			cornerRanges: createUint2Node(),

			// the pixel and triangle area of each corner
			corners: createUint2Node(),

			outputTarget: textureStore( createOutputTarget() ).toReadOnly(),
			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadOnly(),
			target: storage( new StorageBufferAttribute( 1, 4 ), 'vec4f' ),

			globalId: globalId,
		};

		const { cornerRanges, corners, outputTarget, sampleCountTarget, target } = params;
		const fn = wgslTagFn/* wgsl */`
			fn compute( vertexStart: u32, vertexCount: u32, globalId: vec3u ) -> void {

				if ( globalId.x >= vertexCount ) {

					return;

				}

				let dims = textureDimensions( ${ outputTarget } );
				let range = ${ linearTextureLoadUintFn }( ${ cornerRanges }, vertexStart + globalId.x ).rg;
				var sum = vec4f( 0.0 );
				for ( var i = range.x; i < range.y; i ++ ) {

					let corner = ${ linearTextureLoadUintFn }( ${ corners }, i ).rg;
					let pixel = vec2u( corner.r % dims.x, corner.r / dims.x );
					let samples = textureLoad( ${ sampleCountTarget }, pixel ).r & ${ SAMPLE_COUNT_MASK }u;

					// the output's rows are flipped
					let texel = vec2u( pixel.x, dims.y - 1u - pixel.y );
					let light = vec3f(
						textureLoad( ${ outputTarget }, texel, 0 ).r,
						textureLoad( ${ outputTarget }, texel, 1 ).r,
						textureLoad( ${ outputTarget }, texel, 2 ).r,
					);

					// weigh each corner by its samples and its triangle's area
					let weight = f32( samples ) * bitcast<f32>( corner.g );
					sum += weight * vec4f( light, 1.0 );

				}

				if ( sum.a > 0.0 ) {

					${ target }[ globalId.x ] = sum / sum.a;

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
