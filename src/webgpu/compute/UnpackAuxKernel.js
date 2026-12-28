import { ComputeKernel } from './ComputeKernel.js';
import { textureStore, uniform, globalId } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { createAuxImageTarget, createAuxTarget } from './targets.js';
import { unpackAuxAlbedoFn, unpackAuxNormalFn, AUX_LAYERS } from '../nodes/auxiliary.wgsl.js';

// Unpacks the auxiliary target into separate albedo and normal images
export class UnpackAuxKernel extends ComputeKernel {

	constructor() {

		const params = {
			auxTarget: textureStore( createAuxTarget() ).toReadOnly(),
			albedoTarget: textureStore( createAuxImageTarget() ).toWriteOnly(),
			normalTarget: textureStore( createAuxImageTarget() ).toWriteOnly(),

			// 1 writes the normals in [-1,1] rather than [0,1]
			signedNormals: uniform( 0, 'uint' ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				let dims = textureDimensions( ${ params.auxTarget } );
				if ( globalId.x >= dims.x || globalId.y >= dims.y ) {

					return;

				}

				var packed: vec3u;
				for ( var layer = 0u; layer < ${ AUX_LAYERS }u; layer ++ ) {

					packed[ layer ] = textureLoad( ${ params.auxTarget }, globalId.xy, layer ).r;

				}

				var normal = ${ unpackAuxNormalFn }( packed );
				if ( ${ params.signedNormals } == 1u ) {

					normal = normal * 2.0 - 1.0;

				}

				textureStore( ${ params.albedoTarget }, globalId.xy, vec4f( ${ unpackAuxAlbedoFn }( packed ), 1.0 ) );
				textureStore( ${ params.normalTarget }, globalId.xy, vec4f( normal, 1.0 ) );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
