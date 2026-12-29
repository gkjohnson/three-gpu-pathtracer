import { StorageBufferAttribute, Vector2 } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';
import {
	rngInit, rand1, rand2, RNG_INDEX_ALPHA_TEST, RNG_INDEX_RUSSIAN_ROULETTE, RNG_INDEX_MEDIUM_DIRECTION, RNG_INDEX_MEDIUM_DISTANCE,
	RNG_INDEX_RAY_JITTER,
} from '../../nodes/random.wgsl.js';
import {
	rayDataStruct, traceQueuedRayStruct, queuedShadowRayStruct, rayQueueStruct, shadowRayQueueStruct, intersectionResultStruct,
	slotListsStruct, SLOT_LIST_COUNT, TRACED_LIST, SHADE_LIST, SORTED_LIST,
} from './structs.js';
import { getTraceHitFn } from './traceHit.wgsl.js';
import {
	addToMediumStackFn, removeFromMediumStackFn, getCombinedMediumFn, getSubsurfaceMediumFn,
	isSubsurfaceMaterialFn, getShadowMediumStackFn, getShadowMediumDepthFn, sampleFogDistanceFn,
} from '../../nodes/medium.wgsl.js';
import { sampleHenyeyGreensteinFn, henyeyGreensteinPdfFn } from '../../nodes/sampling.wgsl.js';
import { dispersionColorWeightFunc } from '../../nodes/material.wgsl.js';
import { cameraSurfaceStruct, materialMediumStruct, scatterRecordStruct, SCATTER_TRANSMISSION } from '../../nodes/structs.wgsl.js';
import { countBounceFn } from '../../nodes/bounceCounts.wgsl.js';
import { clampPathContributionFunc, isTerminatingScatterFunc, offsetRayOriginFunc } from '../../nodes/utils.wgsl.js';
import { getShadowRayFn } from '../../nodes/lights.wgsl.js';
import { ifFeature, ifCameraSurface, ifLightCache, ifMedium } from '../../nodes/features.js';

// Pure material evaluation: live slots evaluate the vertex staged by LogicKernel, a surface or a scatter event in
// fog, sample the next direction, and enqueue the next bounce ray plus the NEE shadow ray toward the light
// LogicKernel selected.
export class MaterialKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),
			targetDimensions: uniform( new Vector2() ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			rayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
			shadowRayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), shadowRayQueueStruct ),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),
			rayIntersectionsStorage: storage( new StorageBufferAttribute( 1, 1 ), intersectionResultStruct ).toReadOnly(),

			globalId: globalId,
		};

		const sampleTrianglePointFn = contextProxyFn( 'bvhData.fns.sampleTrianglePoint' );
		const surfaceRecordStruct = contextProxy( 'shadingModel.structs.surfaceRecord' );
		const getSurfaceRecordFn = contextProxyFn( 'shadingModel.fns.getSurfaceRecord' );
		const initSurfaceRecordFn = contextProxyFn( 'shadingModel.fns.initSurfaceRecord' );
		const getCameraSurfaceFn = contextProxyFn( 'camera.getCameraSurface' );
		const bsdfSampleFn = contextProxyFn( 'shadingModel.fns.bsdfSample' );
		const bsdfEvalPdfFn = contextProxyFn( 'shadingModel.fns.bsdfEvalPdf' );
		const getMaterialMediumFn = contextProxyFn( 'shadingModel.fns.getMaterialMedium' );
		const applyDispersionFn = contextProxyFn( 'shadingModel.fns.applyDispersion' );
		const isAuxSurfaceFn = contextProxyFn( 'shadingModel.fns.isAuxSurface' );
		const isMatteFn = contextProxyFn( 'shadingModel.fns.isMatte' );
		const getReflectanceFn = contextProxyFn( 'shadingModel.fns.getReflectance' );
		const getUnshadowedLightFn = contextProxyFn( 'lightsInfo.getUnshadowedLight' );
		const objectsStorage = contextProxy( 'bvhData.storage.objects' );

		const filterGlossy = contextProxy( 'filterGlossy' );
		const maxBounces = contextProxy( 'maxBounces' );
		const maxTransparentBounces = contextProxy( 'maxTransparentBounces' );
		const maxDiffuseBounces = contextProxy( 'maxDiffuseBounces' );
		const maxGlossyBounces = contextProxy( 'maxGlossyBounces' );
		const maxTransmissiveBounces = contextProxy( 'maxTransmissiveBounces' );
		const maxFogBounces = contextProxy( 'maxFogBounces' );

		// Queues the NEE shadow ray toward the light LogicKernel selected, from the hit point and its normal ( zero in
		// fog ), with the light it adds to the path, and returns its index in the queue. A whole struct is written to the
		// buffer, which Safari needs
		const queueShadowRayFn = wgslTagFn/* wgsl */`
			fn queueShadowRay( index: u32, traceResult: ${ intersectionResultStruct }, hitPoint: vec3f, hitNormal: vec3f, light: vec4f ) -> i32 {

				var shadowRay: ${ rayStruct };
				${ getShadowRayFn }( hitPoint, hitNormal, traceResult.lightDirection, traceResult.lightDist, &shadowRay );

				var queuedRay: ${ queuedShadowRayStruct };
				queuedRay.origin = shadowRay.origin;
				queuedRay.direction = shadowRay.direction;
				queuedRay.maxDist = shadowRay.maxDist;
				queuedRay.slot = index;
				queuedRay.light = light;

				let shadowIndex = atomicAdd( &${ params.shadowRayQueue }.length, 1u );
				${ params.shadowRayQueue }.rays[ shadowIndex ] = queuedRay;
				return i32( shadowIndex );

			}
		`;

		// Queues the path's next segment to be traced, in fog up to a scatter distance sampled with the segment's own
		// random sequence index, which LogicKernel resolves. The path's medium has to be up to date in the buffer. A whole
		// struct is written to the buffer, which Safari needs
		const queueRayFn = wgslTagFn/* wgsl */`
			fn queueRay(
				index: u32, input: ${ rayDataStruct }, origin: vec3f, direction: vec3f, rngIndex: u32, maxDist: f32,
				throughput: vec3f, isCameraPath: u32,
			) -> void {

				let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
				${ rngInit }( ${ params.globalSeed }, indexUV, input.sampleIndex, rngIndex );
				var scatterDist = 0.0;
				${ ifFeature( 'FOG' )/* wgsl */`
					let medium = ${ params.rayDataStorage }[ index ].medium;
					scatterDist = ${ sampleFogDistanceFn }( medium, throughput, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DISTANCE } ) );
					${ params.rayDataStorage }[ index ].scatterDist = scatterDist;
				` }

				var queuedRay: ${ traceQueuedRayStruct };
				queuedRay.origin = origin;
				queuedRay.direction = direction;
				queuedRay.isCameraPath = isCameraPath;
				queuedRay.maxDist = select( maxDist, select( scatterDist, min( maxDist, scatterDist ), maxDist > 0.0 ), scatterDist > 0.0 );

				let rayIndex = atomicAdd( &${ params.rayQueue }.length, 1u );
				${ params.rayQueue }.rays[ rayIndex ] = queuedRay;
				${ params.rayDataStorage }[ index ].rayIntersectionIndex = i32( rayIndex );

			}
		`;

		const fn = wgslTagFn/* wgsl */`

			fn compute(
				globalSeed: u32,
				targetDimensions: vec2u,

				globalId: vec3u
			) -> void {

				let rayDataStorage = &${ params.rayDataStorage };
				let listStride = arrayLength( &${ params.slotLists }.slots ) / ${ SLOT_LIST_COUNT }u;

				// past the end of the shade list
				if ( globalId.x >= atomicLoad( &${ params.slotLists }.shadeLength ) ) {

					return;

				}

				var index = ${ params.slotLists }.slots[ ${ SHADE_LIST }u * listStride + globalId.x ];

				${ ifFeature( 'MATERIAL_GRAPHS' )/* wgsl */`
					// read the slots in their sorted order
					index = ${ params.slotLists }.slots[ ${ SORTED_LIST }u * listStride + globalId.x ];
				` }

				// add the slot to the traced list for the next pass
				let tracedIndex = atomicAdd( &${ params.slotLists }.tracedLength, 1u );
				${ params.slotLists }.slots[ ${ TRACED_LIST }u * listStride + tracedIndex ] = index;

				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let input = ${ params.rayDataStorage }[ index ];
				var isWalking = false;
				var subsurfaceBounces = 0u;
				${ ifFeature( 'SUBSURFACE' )/* wgsl */`
					isWalking = input.walkPending != 0u;
					subsurfaceBounces = input.subsurfaceBounces;
				` }
				if ( ! isWalking ) {

					// evaluate the vertex the path's last ray found. Paths still walking a medium have none
					let traceResult = ${ params.rayIntersectionsStorage }[ u32( input.rayIntersectionIndex ) ];
					let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
					${ rngInit }( globalSeed, indexUV, input.sampleIndex, input.bounce + input.alphaDepth + subsurfaceBounces );

					// the medium the path is in, which the bsdf sample may enter or exit, and the volumes its shadow ray starts in
					${ ifMedium/* wgsl */`
						var medium = input.medium;
						var shadowStack = medium.stack;
					` }
					var throughputColor = input.throughputColor;

					// The vertex's next direction, its evaluation toward the light LogicKernel selected, and where the
					// bounce and shadow rays start. The shadow ray leaves the hit point, offset off the surface along its
					// normal, which stays zero in fog
					var scatterRec: ${ scatterRecordStruct };
					var lightEvalColor = vec3f( 0.0 );
					var lightEvalPdf = 0.0;
					var bounceOrigin = input.origin;
					var shadowHitPoint = input.origin;
					var shadowHitNormal = vec3f( 0.0 );
					var minPdf = input.minPdf;
					var isCameraPath = 0u;
					var keepsScatterPdf = false;
					var bounceCounts = input.bounceCounts;
					var isTerminated = false;

					// without fog the surface branch below is a plain block
					${ ifFeature( 'FOG' )/* wgsl */`
						if ( input.fogScatter != 0u ) {

							// A scatter event in fog, staged at "origin" by LogicKernel. The phase function is its own pdf, so a
							// sample's weight is one. Out of fog bounces the path ends here, keeping the light sampled at it
							lightEvalPdf = ${ henyeyGreensteinPdfFn }( dot( input.direction, traceResult.lightDirection ), medium.anisotropy );
							lightEvalColor = vec3f( lightEvalPdf );
							scatterRec.direction = ${ sampleHenyeyGreensteinFn }( input.direction, medium.anisotropy, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DIRECTION } ) );
							scatterRec.pdf = ${ henyeyGreensteinPdfFn }( dot( input.direction, scatterRec.direction ), medium.anisotropy );
							scatterRec.color = vec3f( scatterRec.pdf );
							isTerminated = input.fogBounces >= ${ maxFogBounces };
							rayDataStorage[ index ].fogBounces = input.fogBounces + 1u;
							rayDataStorage[ index ].fogScatter = 0u;

						} else
					` } {

						let hit = ${ getTraceHitFn }( traceResult, input.bounce );
						let objectInfo = ${ objectsStorage }[ u32( hit.objectIndex ) ];
						let view = - input.direction;

						// blur glossy surfaces after low-probability bounces to suppress fireflies,
						// from the Cycles "filter glossy" approach in integrator/surface_shader.h
						let blurRoughness = sqrt( clamp( 1.0 - ${ filterGlossy } * input.minPdf, 0.0, 1.0 ) ) * 0.5;

						var hitPoint: vec3f;
						var surface: ${ surfaceRecordStruct };
						${ ifMedium/* wgsl */`
							var materialMedium: ${ materialMediumStruct };
						` }
						${ ifCameraSurface/* wgsl */`
							if ( input.bounce == 0u ) {

								// read the surface again, since the path only keeps its position and normal
								var cameraSurface: ${ cameraSurfaceStruct };
								${ getCameraSurfaceFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &cameraSurface );
								hitPoint = input.origin;
								surface = ${ initSurfaceRecordFn }( cameraSurface );

							} else
						` } {

							var vertexData = ${ sampleTrianglePointFn }( hit.barycoord, hit.indices, objectInfo.attributesOffset );
							vertexData.normal = normalize( transpose( objectInfo.inverseMatrixWorld ) * vec4f( vertexData.normal.xyz, 0.0 ) );
							vertexData.tangent = vec4f( ( objectInfo.matrixWorld * vec4f( vertexData.tangent.xyz, 0.0 ) ).xyz, vertexData.tangent.w );
							vertexData.position = ( objectInfo.matrixWorld * vec4f( vertexData.position, 1.0 ) ).xyz;

							hitPoint = vertexData.position.xyz;
							surface = ${ getSurfaceRecordFn }( objectInfo.materialIndex, objectInfo.color, vertexData, hit, view, blurRoughness );
							${ ifMedium/* wgsl */`
								materialMedium = ${ getMaterialMediumFn }( objectInfo.materialIndex );
							` }

						}

						// a matte surface hit by the camera ray renders as a fully transparent, behind the lights its
						// segment passed, which stay opaque: at this point the result holds only those light hits
						let isMatte = ${ isMatteFn }( surface ) && input.bounce == 0u;
						if ( isMatte ) {

							rayDataStorage[ index ].resultColor = vec4f( input.resultColor.rgb, select( 0.0, 1.0, input.cameraHitLight != 0u ) );
							rayDataStorage[ index ].throughputColor = vec3f( 0.0 );
							return;

						}

						// Stochastically pass through partially transparent surfaces by re-enqueueing
						// the ray at the hit point, advancing the alpha depth but not the bounce count. A
						// fog volume's boundary is always passed, entering or leaving its volume
						let passesThrough = ${ ifFeature( 'FOG' )/* wgsl */`materialMedium.fogVolume ||` } ${ rand1 }( ${ RNG_INDEX_ALPHA_TEST } ) > surface.opacity;
						if ( passesThrough ) {

							// out of transparent bounces, so stop rather than shading a surface that
							// should be invisible. A zeroed throughput terminates in LogicKernel.
							if ( input.alphaDepth >= ${ maxTransparentBounces } ) {

								rayDataStorage[ index ].throughputColor = vec3f( 0.0 );
								return;

							}

							${ ifFeature( 'FOG' )/* wgsl */`
								if ( materialMedium.fogVolume ) {

									var stack = medium.stack;
									if ( hit.side > 0.0 ) {

										${ addToMediumStackFn }( &stack, objectInfo.materialIndex );

									} else {

										${ removeFromMediumStackFn }( &stack, objectInfo.materialIndex );

									}

									// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
									medium = ${ getCombinedMediumFn }( stack );
									${ params.rayDataStorage }[ index ].medium = medium;

								}
							` }

							let alphaOrigin = ${ offsetRayOriginFunc }( hitPoint, input.direction, hit.normal );
							${ ifFeature( 'SUBSURFACE' )/* wgsl */`
								if ( medium.subsurface != 0u ) {

									// inside a medium, SubsurfaceKernel walks on past the surface, from the surface. No fog
									// distance is sampled for a walked segment
									rayDataStorage[ index ].walkPending = 1u;
									rayDataStorage[ index ].origin = alphaOrigin;
									rayDataStorage[ index ].rayStart = 0.0;
									${ ifFeature( 'FOG' )/* wgsl */`
										rayDataStorage[ index ].scatterDist = 0.0;
									` }

								} else
							` } {

								// the origin advanced to the hit point, so the remaining budget shrinks by the distance already
								// traced. The ray keeps its origin, and only the queued traversal starts past the surface
								let maxDist = max( input.maxDist - hit.dist, 0.0 );
								${ queueRayFn }(
									index, input, alphaOrigin, input.direction, input.bounce + input.alphaDepth + 1u + subsurfaceBounces,
									maxDist, throughputColor, input.isCameraPath,
								);
								rayDataStorage[ index ].rayStart = input.rayStart + hit.dist;
								rayDataStorage[ index ].maxDist = maxDist;

							}

							// the surface is skipped, so the previous scatter still weights the forward MIS
							rayDataStorage[ index ].alphaDepth = input.alphaDepth + 1u;
							return;

						}

						// apply the hero wavelength to dispersive surfaces, folding the spectral weight
						// into the throughput at the path's first dispersive interaction
						${ ifFeature( 'TRANSMISSION' )/* wgsl */`
							let wavelength = abs( input.dispersionWavelength );
							if ( ${ applyDispersionFn }( &surface, wavelength ) && input.dispersionWavelength < 0.0 ) {

								rayDataStorage[ index ].dispersionWavelength = wavelength;
								throughputColor *= ${ dispersionColorWeightFunc }( wavelength );

							}
						` }

						// the surface's emission. Found light clamps at the depth of the segment that found it, as in Cycles
						let emission = surface.emission * traceResult.emissionWeight;
						let emittedLight = ${ clampPathContributionFunc }( throughputColor * emission, input.bounce );

						// end the path with the light cached at the surface, or let LightCacheKernel store the light it finds from here on
						${ ifLightCache/* wgsl */`
							let reflectance = ${ getReflectanceFn }( surface, view );
							if ( any( reflectance > vec3f( 0.0 ) ) ) {

								if ( input.cachedLight.a > 0.0 ) {

									// the denoiser's albedo and normal, if no surface before this one filled them
									if ( unpack4x8unorm( input.auxAlbedo ).a == 0.0 ) {

										rayDataStorage[ index ].auxAlbedo = pack4x8unorm( vec4f( saturate( throughputColor * surface.color ), 1.0 ) );
										rayDataStorage[ index ].auxNormal = pack4x8snorm( vec4f( surface.normal, 0.0 ) );

									}

									let light = emission + reflectance * input.cachedLight.rgb / PI;
									let pathLight = ${ clampPathContributionFunc }( throughputColor * light, input.bounce );
									rayDataStorage[ index ].resultColor += vec4f( pathLight, 0.0 );

									// a zeroed throughput terminates the path
									rayDataStorage[ index ].throughputColor = vec3f( 0.0 );
									return;

								}

								rayDataStorage[ index ].cacheReflectance = pack4x8unorm( vec4f( sqrt( reflectance ), 1.0 ) );
								rayDataStorage[ index ].emittedLight = emittedLight;

							}
						` }

						rayDataStorage[ index ].resultColor += vec4f( emittedLight, 0.0 );

						// the previous vertex's light sample already passed a surface hidden from shadow rays, so this one
						// skips lights behind it. Camera rays have no previous light sample
						var isMISWeighted = input.bounce > 0u;
						${ ifFeature( 'SUBSURFACE' )/* wgsl */`
							isMISWeighted = isMISWeighted && input.mediumScattered == 0u;
						` }
						let isShadowHidden = isMISWeighted && objectInfo.visibleToShadowRays == 0u;
						let skipsLight = isShadowHidden && dot( traceResult.lightDirection, hit.normal ) < 0.0;

						// evaluate the bsdf toward the light LogicKernel selected. The light pdf is 0 if NEE is disabled
						if ( traceResult.lightPdf > 0.0 && ! skipsLight ) {

							let evalRec = ${ bsdfEvalPdfFn }( hit, surface, view, traceResult.lightDirection );
							lightEvalColor = evalRec.color;
							lightEvalPdf = evalRec.pdf;
							shadowHitPoint = hitPoint;
							shadowHitNormal = hit.normal;
							${ ifMedium/* wgsl */`
								shadowStack = ${ getShadowMediumStackFn }(
									medium.stack, objectInfo.materialIndex, hit.side, ! materialMedium.volume,
									input.direction, traceResult.lightDirection, hit.normal,
								);
							` }

						}

						// sample the next bounce direction
						scatterRec = ${ bsdfSampleFn }( hit, surface, view );

						// The first surface the path scatters off fills the denoiser's auxiliary images. Until one is
						// found the last mirror or transmission hit stands in, for paths that reach the environment.
						// The albedo is tinted by the throughput of the surfaces looked past to reach it. The packed
						// albedo's alpha marks the surface found
						let auxFound = unpack4x8unorm( input.auxAlbedo ).a != 0.0;
						if ( ! auxFound ) {

							let isAuxSurface = ${ isAuxSurfaceFn }( surface, scatterRec );
							let auxAlbedo = saturate( throughputColor * surface.color );
							rayDataStorage[ index ].auxAlbedo = pack4x8unorm( vec4f( auxAlbedo, select( 0.0, 1.0, isAuxSurface ) ) );
							rayDataStorage[ index ].auxNormal = pack4x8snorm( vec4f( surface.normal, 0.0 ) );

						}

						isTerminated = all( scatterRec.color == vec3f( 0.0 ) ) || ${ isTerminatingScatterFunc }( scatterRec );
						let isTransmissive = scatterRec.scatterType == ${ SCATTER_TRANSMISSION }u;
						isCameraPath = input.isCameraPath & select( 0u, 1u, isTransmissive );

						// the bounce also counts toward its kind's limit
						let maxTypeBounces = vec3u( ${ maxDiffuseBounces }, ${ maxGlossyBounces }, ${ maxTransmissiveBounces } );
						isTerminated = isTerminated || ${ countBounceFn }( &bounceCounts, scatterRec.scatterType, maxTypeBounces );

						// transmitting through a surface hidden from shadow rays keeps the previous vertex's pdf for MIS, like
						// an alpha pass through
						keepsScatterPdf = isShadowHidden && isTransmissive;

						// track the smallest pdf seen along the path for the glossy filter
						minPdf = min( input.minPdf, scatterRec.pdf );

						// refracting through a volume's surface enters or exits it
						${ ifMedium/* wgsl */`
							if ( isTransmissive && materialMedium.volume ) {

								var stack = medium.stack;
								if ( hit.side > 0.0 ) {

									${ addToMediumStackFn }( &stack, objectInfo.materialIndex );

								} else {

									${ removeFromMediumStackFn }( &stack, objectInfo.materialIndex );

								}

								// a subsurface volume isn't on the stack, refracting into one starts a walk through it
								medium = ${ getCombinedMediumFn }( stack );
								if ( hit.side > 0.0 && ${ isSubsurfaceMaterialFn }( objectInfo.materialIndex ) ) {

									medium = ${ getSubsurfaceMediumFn }( objectInfo.materialIndex );
									medium.stack = stack;

								}

								// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
								${ params.rayDataStorage }[ index ].medium = medium;

							}
						` }

						bounceOrigin = ${ offsetRayOriginFunc }( hitPoint, scatterRec.direction, hit.normal );

					}

					// decide termination now so finished paths skip the bounce trace entirely - a
					// zeroed throughput ends the path in LogicKernel, once its shadow ray is traced
					let newBounce = input.bounce + 1u;
					isTerminated = isTerminated || newBounce >= ${ maxBounces };

					// Russian roulette from the second vertex on, as in Cycles' path_state_continuation_probability
					var newThroughput = throughputColor * scatterRec.color / scatterRec.pdf;
					if ( ! isTerminated && input.bounce >= 1u ) {

						let rrProb = saturate( sqrt( max( max( newThroughput.r, newThroughput.g ), newThroughput.b ) ) );
						isTerminated = rrProb <= 0.0 || ${ rand1 }( ${ RNG_INDEX_RUSSIAN_ROULETTE } ) > rrProb;
						if ( ! isTerminated ) {

							newThroughput /= rrProb;

						}

					}

					rayDataStorage[ index ].throughputColor = select( newThroughput, vec3f( 0.0 ), isTerminated );
					rayDataStorage[ index ].misPdf = select( scatterRec.pdf, input.misPdf, keepsScatterPdf );
					rayDataStorage[ index ].misOrigin = select( bounceOrigin, input.misOrigin, keepsScatterPdf );
					rayDataStorage[ index ].minPdf = minPdf;
					rayDataStorage[ index ].isCameraPath = isCameraPath;
					rayDataStorage[ index ].bounce = newBounce;
					rayDataStorage[ index ].bounceCounts = bounceCounts;
					${ ifFeature( 'SUBSURFACE' )/* wgsl */`
						rayDataStorage[ index ].mediumScattered = 0u;
					` }

					// the NEE shadow ray below still adds the vertex's direct light, so only
					// the bounce segment is skipped for finished paths. Inside a medium, SubsurfaceKernel walks it
					if ( ! isTerminated ) {

						rayDataStorage[ index ].origin = bounceOrigin;
						rayDataStorage[ index ].direction = scatterRec.direction;
						rayDataStorage[ index ].rayStart = 0.0;
						rayDataStorage[ index ].maxDist = 0.0;
						${ ifFeature( 'SUBSURFACE' )/* wgsl */`
							if ( medium.subsurface != 0u ) {

								// no fog distance is sampled for a walked segment
								rayDataStorage[ index ].walkPending = 1u;
								${ ifFeature( 'FOG' )/* wgsl */`
									rayDataStorage[ index ].scatterDist = 0.0;
								` }

							} else
						` } {

							${ queueRayFn }(
								index, input, bounceOrigin, scatterRec.direction, newBounce + input.alphaDepth + subsurfaceBounces,
								0.0, newThroughput, isCameraPath,
							);

						}

					}

					// enqueue the shadow ray toward the light LogicKernel selected
					if ( traceResult.lightPdf > 0.0 && lightEvalPdf > 0.0 ) {

						let light = ${ getUnshadowedLightFn }(
							traceResult.lightPdf, traceResult.lightEmission, traceResult.lightType, lightEvalColor, lightEvalPdf,
							throughputColor, newBounce, ${ maxBounces },
						);
						let shadowIndex = ${ queueShadowRayFn }( index, traceResult, shadowHitPoint, shadowHitNormal, light );
						${ ifMedium/* wgsl */`
							let shadowRays = &${ params.shadowRayQueue }.rays;
							shadowRays[ shadowIndex ].mediumDepth = ${ getShadowMediumDepthFn }( shadowStack, shadowRays[ shadowIndex ].maxDist );
						` }

					}

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
