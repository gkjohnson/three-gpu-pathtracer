import { StructTypeNode } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { wgslTagFn, contextProxy } from 'three-mesh-bvh/webgpu';
import { ShadingModel } from '../shadingModels/ShadingModel.js';
import { hitRecordStruct, scatterRecordStruct } from '../nodes/structs.wgsl.js';
import { getHitOpacityFunc } from '../nodes/material.wgsl.js';

// Only what the alpha test reads
const aoMaterialStruct = new StructTypeNode( {
	// offset 0 floats
	map: 'int',
	alphaMap: 'int',
	vertexColors: 'int',
	transparent: 'int',

	// offset 4 floats
	opacity: 'float',
	alphaTest: 'float',
	side: 'float',
	_alignment0: 'int',

	// offset 8 floats
	mapTransform: 'mat3',
	// offset 20 floats
	alphaMapTransform: 'mat3',
	// total size = 32
}, 'Material' );

// The fields the kernels read
const aoSurfaceRecordStruct = new StructTypeNode( {
	normal: 'vec3f',
	color: 'vec3f',
	emission: 'vec3f',
	opacity: 'f32',
}, 'SurfaceRecord' );

/**
 * Shading model for baking ambient occlusion. A hit emits its distance's share of the radius
 * and ends the path, so with a white background a texel accumulates how open its hemisphere is,
 * with occluders fading in as they get closer, as Substance Painter's baker does.
 */
export class AOMapShadingModel extends ShadingModel {

	/**
	 * @param {Object} [options]
	 * @param {number} [options.radius=1] - Distance at which an occluder stops counting.
	 * @param {boolean} [options.falloff=true] - Whether an occluder fades in with distance, or
	 *   counts fully anywhere within the radius as in Cycles.
	 */
	constructor( options = {} ) {

		super();

		const { radius = 1, falloff = true } = options;
		this.radius = uniform( radius );
		this.falloff = uniform( falloff ? 1 : 0, 'uint' );

	}

	updateFunctions() {

		super.updateFunctions();

		const { structs, fns, radius, falloff } = this;
		structs.material = aoMaterialStruct;
		structs.surfaceRecord = aoSurfaceRecordStruct;

		// alpha tested surfaces are passed as in the glTF model
		fns.getHitOpacity = getHitOpacityFunc;

		const objects = contextProxy( 'bvhData.storage.objects' );

		// the opacity for transparent surfaces, and the hit's occlusion as its emission
		fns.getSurfaceRecord = wgslTagFn/* wgsl */`

			fn getSurfaceRecord(
				materialIndex: u32,
				objectColor: vec4f,
				vertexData: ${ contextProxy( 'bvhData.structs.attributes' ) },
				hit: ${ hitRecordStruct },
				view: vec3f,
				blurRoughness: f32,
			) -> ${ structs.surfaceRecord } {

				// occluders past the radius count as open
				var occlusion = step( ${ radius }, hit.dist );
				if ( ${ falloff } != 0u ) {

					occlusion = smoothstep( 0.0, ${ radius }, hit.dist );

				}

				let attributesOffset = ${ objects }[ hit.objectIndex ].attributesOffset;

				var surf: ${ structs.surfaceRecord };
				surf.normal = hit.normal;
				surf.color = vec3f( 1.0 );
				surf.emission = vec3f( occlusion );
				surf.opacity = ${ fns.getHitOpacity }( materialIndex, objectColor.a, hit.indices, attributesOffset, hit.barycoord, hit.side );
				return surf;

			}

		`;

		// no light is gathered or scattered from the hit, the emission above is the whole result
		fns.bsdfSample = wgslTagFn/* wgsl */`

			fn aoBsdfSample( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, worldWo: vec3f ) -> ${ scatterRecordStruct } {

				return ${ scatterRecordStruct }();

			}

		`;

		fns.bsdfEvalPdf = wgslTagFn/* wgsl */`

			fn aoBsdfEvalPdf( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, worldWo: vec3f, worldWi: vec3f ) -> ${ scatterRecordStruct } {

				return ${ scatterRecordStruct }();

			}

		`;

	}

	detectFeatures( material, features ) {

		super.detectFeatures( material, features );

		// "getHitOpacity" only tests the opacity with this on
		if ( material.transparent || material.alphaTest > 0.0 ) {

			features.setUsed( 'ALPHA_TEST' );

		}

	}

	writeMaterialsBuffer( materials ) {

		// NOTE: make the minimum material buffer length 2 in order to avoid TSL converting it to a scalar
		const length = aoMaterialStruct.getLength();
		const floatArray = new Float32Array( Math.max( materials.length, 2 ) * length );
		const intArray = new Int32Array( floatArray.buffer );
		for ( let i = 0, l = materials.length; i < l; i ++ ) {

			const m = materials[ i ];
			let index = i * length;

			// offset 0
			intArray[ index ++ ] = this.getTextureDescriptor( m, 'map' );
			intArray[ index ++ ] = this.getTextureDescriptor( m, 'alphaMap' );
			intArray[ index ++ ] = Number( m.vertexColors );
			intArray[ index ++ ] = Number( m.transparent );

			// offset 4
			// every surface is double sided so rays leaving through the back of a surface still count as blocked
			floatArray[ index ++ ] = m.opacity;
			floatArray[ index ++ ] = m.alphaTest;
			floatArray[ index ++ ] = 0;
			index ++;

			// offset 8
			index += this.writeTextureMatrixToArray( m, 'map', floatArray, index );
			index += this.writeTextureMatrixToArray( m, 'alphaMap', floatArray, index );

		}

		return { materialData: intArray };

	}

}
