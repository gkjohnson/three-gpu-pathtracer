import { Texture } from 'three/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { texture, textureStore, globalId } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { createAuxImageTarget } from './targets.js';

// Maps an image of normals from [0,1] to [-1,1]
export class SignNormalsKernel extends ComputeKernel {

	constructor() {

		const params = {
			normalTexture: texture( new Texture() ),
			signedTarget: textureStore( createAuxImageTarget() ).toWriteOnly(),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				let dims = textureDimensions( ${ params.signedTarget } );
				if ( globalId.x >= dims.x || globalId.y >= dims.y ) {

					return;

				}

				let normal = textureLoad( ${ params.normalTexture }, globalId.xy, 0 ).xyz * 2.0 - 1.0;
				textureStore( ${ params.signedTarget }, globalId.xy, vec4f( normal, 1.0 ) );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
