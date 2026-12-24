/** @import { DirectionalLight } from 'three/webgpu' */
/** @import { VertexLightmapCamera } from './VertexLightmapCamera.js' */
import { Vector3 } from 'three/webgpu';
import { uniform } from 'three/tsl';
import { contextProxy, wgslTagCode, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LightmapShadingModel } from './LightmapShadingModel.js';
import { hitRecordStruct, scatterRecordStruct } from '../nodes/structs.wgsl.js';
import { iorToF0Func, linearTextureLoadFn, linearTextureLoadUintFn, schlickFresnelVecFunc } from '../nodes/utils.wgsl.js';
import { NO_VERTICES } from './VertexLightmapCamera.js';

// how much farther than its radius from a light's direction still counts as the light
const DIRECTION_EPSILON = 1e-5;

/**
 * Shading model for baking light into vertices with `VertexLightmapCamera`. Like `LightmapShadingModel`, but without the light
 * that comes straight from the given directional lights, for a renderer that adds them with their shadows. What they light
 * still bounces on.
 *
 * The bake is its own radiosity cache: a path ends at the first surface it reaches, which gives back the light baked at its
 * vertices so far, so every sample adds a bounce. The first samples read a cache that's still dark, and have to be discarded.
 */
export class VertexLightmapShadingModel extends LightmapShadingModel {

	/**
	 * @param {VertexLightmapCamera} camera - The camera the bake renders with.
	 * @param {Array<DirectionalLight>} [liveLights=[]]
	 */
	constructor( camera, liveLights = [] ) {

		super();

		this.camera = camera;

		this.liveLights = liveLights.map( light => {

			const direction = new Vector3().setFromMatrixPosition( light.matrixWorld );
			direction.sub( new Vector3().setFromMatrixPosition( light.target.matrixWorld ) ).normalize();
			return { direction: uniform( direction ), minCosine: uniform( Math.cos( light.radius ?? 0 ) - DIRECTION_EPSILON ) };

		} );

	}

	updateFunctions() {

		super.updateFunctions();

		const { structs, fns } = this;
		const lightmapGetSurfaceRecord = fns.getSurfaceRecord.proxyNode;
		const lightmapBsdfSample = fns.bsdfSample.proxyNode;
		const lightmapBsdfEvalPdf = fns.bsdfEvalPdf.proxyNode;

		const { cache, cacheIds } = this.camera;

		// whether the path ends at the hit. Clear glass has no light of its own to give back, so it's passed
		const isCachedFn = wgslTagFn/* wgsl */`
			fn isCached( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord } ) -> bool {

				return hit.bounce > 0u && surf.transmission <= 0.0;

			}
		`;

		// the light a surface sends back from what's baked at its vertices
		const getCachedRadianceFn = wgslTagFn/* wgsl */`
			fn getCachedRadiance( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, view: vec3f ) -> vec3f {

				let start = ${ linearTextureLoadUintFn }( ${ cacheIds }, u32( hit.objectIndex ) ).r;
				if ( start == ${ NO_VERTICES }u ) {

					return vec3f( 0.0 );

				}

				let vertexCount = ${ this.camera._vertexCountUniform };
				var front = vec3f( 0.0 );
				var back = vec3f( 0.0 );
				for ( var i = 0u; i < 3u; i ++ ) {

					let vertex = ${ linearTextureLoadUintFn }( ${ cacheIds }, start + hit.indices[ i ] ).r;
					front += ${ linearTextureLoadFn }( ${ cache }, vertex ).rgb * hit.barycoord[ i ];
					back += ${ linearTextureLoadFn }( ${ cache }, vertex + vertexCount ).rgb * hit.barycoord[ i ];

				}

				let near = select( back, front, hit.side > 0.0 );
				let far = select( front, back, hit.side > 0.0 );

				// what's reflected is taken to be as rough as the rest
				let f0 = min( vec3f( ${ iorToF0Func }( surf.ior ) ) * surf.specularColor, vec3f( 1.0 ) );
				let reflected = surf.specularIntensity * ${ schlickFresnelVecFunc }( saturate( dot( surf.normal, view ) ), f0, vec3f( 1.0 ) );
				let scattered = ( 1.0 - surf.scatter ) * surf.color + surf.scatter * ( 1.0 - surf.scatterForward ) * surf.scatterColor;
				let through = surf.scatter * surf.scatterForward * surf.scatterColor;
				let nearColor = mix( mix( scattered, vec3f( 1.0 ), reflected ), surf.color, surf.metalness );
				let farColor = ( 1.0 - surf.metalness ) * ( 1.0 - reflected ) * through;
				return ( nearColor * near + farColor * far ) / PI;

			}
		`;

		fns.getSurfaceRecord = wgslTagFn/* wgsl */`

			fn vertexLightmapGetSurfaceRecord(
				materialIndex: u32,
				objectColor: vec4f,
				vertexData: ${ contextProxy( 'bvhData.structs.attributes' ) },
				hit: ${ hitRecordStruct },
				view: vec3f,
				blurRoughness: f32,
			) -> ${ structs.surfaceRecord } {

				var surf = ${ lightmapGetSurfaceRecord }( materialIndex, objectColor, vertexData, hit, view, blurRoughness );
				if ( ${ isCachedFn }( hit, surf ) ) {

					surf.emission += ${ getCachedRadianceFn }( hit, surf, view );

				}

				return surf;

			}

		`;

		fns.bsdfSample = wgslTagFn/* wgsl */`

			fn vertexLightmapBsdfSample( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, worldWo: vec3f ) -> ${ scatterRecordStruct } {

				if ( ${ isCachedFn }( hit, surf ) ) {

					return ${ scatterRecordStruct }();

				}

				return ${ lightmapBsdfSample }( hit, surf, worldWo );

			}

		`;
		const isLiveLight = this.liveLights.reduce( ( previous, { direction, minCosine } ) => {

			return wgslTagCode/* wgsl */`${ previous } || dot( worldWi, ${ direction } ) >= ${ minCosine }`;

		}, wgslTagCode/* wgsl */`false` );

		fns.bsdfEvalPdf = wgslTagFn/* wgsl */`

			fn vertexLightmapBsdfEvalPdf( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, worldWo: vec3f, worldWi: vec3f ) -> ${ scatterRecordStruct } {

				// a vertex leaves out the live lights, and the cache only has the others
				let isLive = ${ isLiveLight };
				if ( ( hit.bounce == 0u && isLive ) || ( ${ isCachedFn }( hit, surf ) && ! isLive ) ) {

					return ${ scatterRecordStruct }();

				}

				return ${ lightmapBsdfEvalPdf }( hit, surf, worldWo, worldWi );

			}

		`;

	}

}
