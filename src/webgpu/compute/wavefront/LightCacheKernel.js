import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rngInit } from '../../nodes/random.wgsl.js';
import { ifFeature, ifLightCache } from '../../nodes/features.js';
import { rayDataStruct, intersectionResultStruct, slotListsStruct, NO_PIXEL, SLOT_LIST_COUNT, TRACED_LIST } from './structs.js';
import { getTraceHitFn } from './traceHit.wgsl.js';
import { lightCacheRecordStruct, MAX_CACHE_SURFACES, MIN_CACHE_WEIGHT } from '../../nodes/structs.wgsl.js';

// Reads and fills the light cache between LogicKernel and MaterialKernel. At a new hit it reads the cached light, and for a
// finished path it stores the light found at its surfaces. It's empty without a light cache.
export class LightCacheKernel extends ComputeKernel {

	constructor() {

		const params = {
			globalSeed: uniform( 0, 'uint' ),

			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),
			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			rayIntersectionsStorage: storage( new StorageBufferAttribute( 1, 1 ), intersectionResultStruct ).toReadOnly(),
			records: storage( new StorageBufferAttribute( 1, 1 ), lightCacheRecordStruct ),

			globalId: globalId,
		};

		const getLightFn = contextProxyFn( 'lightCache.fns.getLight' );
		const getCellFn = contextProxyFn( 'lightCache.fns.getCell' );
		const addDistanceFn = contextProxyFn( 'lightCache.fns.addDistance' );
		const addLightFn = contextProxyFn( 'lightCache.fns.addLight' );

		const fn = wgslTagFn/* wgsl */`

			fn compute( globalSeed: u32, globalId: vec3u ) -> void {

				${ ifLightCache/* wgsl */`
					if ( globalId.x >= atomicLoad( &${ params.slotLists }.logicLength ) ) {

						return;

					}

					let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;
					let index = ${ params.slotLists }.slots[ ${ TRACED_LIST }u * listStride + globalId.x ];
					let rayDataStorage = &${ params.rayDataStorage };
					let records = &${ params.records };
					let bounce = rayDataStorage[ index ].bounce;

					// a new path starts without records
					let firstRecord = index * ${ MAX_CACHE_SURFACES }u;
					var surfaceCount = 0u;
					if ( bounce > 0u ) {

						surfaceCount = records[ firstRecord ].surfaceCount;

					}

					let isFinished = rayDataStorage[ index ].pixelIndex == ${ NO_PIXEL }u;

					// medium walks and fog scatters aren't at a surface
					var isSurfaceHit = ! isFinished;
					var subsurfaceBounces = 0u;
					${ ifFeature( 'SUBSURFACE' )/* wgsl */`
						isSurfaceHit = isSurfaceHit && rayDataStorage[ index ].walkPending == 0u;
						subsurfaceBounces = rayDataStorage[ index ].subsurfaceBounces;
					` }
					${ ifFeature( 'FOG' )/* wgsl */`
						isSurfaceHit = isSurfaceHit && rayDataStorage[ index ].fogScatter == 0u;
					` }

					// finish the last hit's record, if MaterialKernel found its surface can be cached
					let cacheReflectance = rayDataStorage[ index ].cacheReflectance;
					rayDataStorage[ index ].cacheReflectance = 0u;
					if ( bounce > 0u && cacheReflectance != 0u && surfaceCount < ${ MAX_CACHE_SURFACES }u ) {

						let record = firstRecord + surfaceCount;
						let throughput = records[ record ].weight;
						let rootReflectance = unpack4x8unorm( cacheReflectance ).rgb;
						let weight = throughput * rootReflectance * rootReflectance;
						if ( records[ record ].cell != - 1 && all( weight > vec3f( ${ MIN_CACHE_WEIGHT } ) ) ) {

							// include the surface's own emission, so subtracting "colorBefore" later keeps it out of the cache
							records[ record ].colorBefore = records[ record ].colorBefore + rayDataStorage[ index ].emittedLight;
							records[ record ].weight = weight;
							surfaceCount ++;

							// a path that ended at the surface, with a zeroed throughput, traced no ray from it
							if ( any( rayDataStorage[ index ].throughputColor > vec3f( 0.0 ) ) ) {

								var distance = - 1.0;
								if ( isSurfaceHit ) {

									distance = ${ params.rayIntersectionsStorage }[ u32( rayDataStorage[ index ].rayIntersectionIndex ) ].dist;

								}

								${ addDistanceFn }( records[ record ].cell, distance );

							}

						}

					}

					if ( isFinished ) {

						let resultColor = rayDataStorage[ index ].resultColor.rgb;
						for ( var i = 0u; i < surfaceCount; i ++ ) {

							let record = firstRecord + i;
							let light = ${ Math.PI } * ( resultColor - records[ record ].colorBefore ) / records[ record ].weight;
							${ addLightFn }( records[ record ].cell, light );

						}

						surfaceCount = 0u;

					} else if ( isSurfaceHit ) {

						// a new surface hit
						let traceResult = ${ params.rayIntersectionsStorage }[ u32( rayDataStorage[ index ].rayIntersectionIndex ) ];
						let hit = ${ getTraceHitFn }( traceResult, bounce );
						let rayDistance = rayDataStorage[ index ].rayStart + hit.dist;
						let position = rayDataStorage[ index ].origin + rayDataStorage[ index ].direction * rayDistance;

						let pixelIndex = rayDataStorage[ index ].pixelIndex;
						let indexUV = vec2u( pixelIndex >> 16, pixelIndex & 0xFFFF );
						let rngIndex = bounce + rayDataStorage[ index ].alphaDepth + subsurfaceBounces;
						${ rngInit }( globalSeed, indexUV, rayDataStorage[ index ].sampleIndex, rngIndex );

						let light = ${ getLightFn }( position, hit, rayDistance, rayDataStorage[ index ].misPdf );
						if ( light.a == 0.0 && surfaceCount < ${ MAX_CACHE_SURFACES }u ) {

							// the weight is the path's throughput until the surface's reflectance is known
							let record = firstRecord + surfaceCount;
							records[ record ].cell = ${ getCellFn }( position, hit );
							records[ record ].weight = rayDataStorage[ index ].throughputColor;
							records[ record ].colorBefore = rayDataStorage[ index ].resultColor.rgb;

						}

						rayDataStorage[ index ].cachedLight = light;

					}

					records[ firstRecord ].surfaceCount = surfaceCount;
				` }

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
