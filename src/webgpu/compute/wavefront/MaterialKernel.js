import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';
import { rngInit, rand1, rand2, RNG_INDEX_ALPHA_TEST, RNG_INDEX_RUSSIAN_ROULETTE, RNG_INDEX_MEDIUM_DIRECTION, RNG_INDEX_MEDIUM_DISTANCE } from '../../nodes/random.wgsl.js';
import {
	rayDataStruct, traceQueuedRayStruct, queuedShadowRayStruct, rayQueueStruct, shadowRayQueueStruct, slotListsStruct,
	SLOT_LIST_COUNT, TRACED_LIST, SHADE_LIST,
} from './structs.js';
import {
	addToMediumStackFn, removeFromMediumStackFn, getCombinedMediumFn, getSubsurfaceMediumFn,
	isSubsurfaceMaterialFn, getShadowMediumStackFn, getShadowMediumDepthFn, sampleFogDistanceFn,
} from '../../nodes/medium.wgsl.js';
import { sampleHenyeyGreensteinFn, henyeyGreensteinPdfFn } from '../../nodes/sampling.wgsl.js';
import { dispersionColorWeightFunc } from '../../nodes/material.wgsl.js';
import { scatterRecordStruct, SCATTER_TRANSMISSION } from '../../nodes/structs.wgsl.js';
import { countBounceFn } from '../../nodes/bounceCounts.wgsl.js';
import { isTerminatingScatterFunc, offsetRayOriginFunc } from '../../nodes/utils.wgsl.js';
import { getShadowRayFn } from '../../nodes/lights.wgsl.js';
import { ifFeature, ifLightCache, ifMedium } from '../../nodes/features.js';

// Pure material evaluation: live slots evaluate the vertex staged by LogicKernel, a surface or a scatter event in
// fog, sample the next direction, and enqueue the next bounce ray plus the NEE shadow ray toward the light
// LogicKernel selected.
export class MaterialKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			rayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
			shadowRayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), shadowRayQueueStruct ),
			slotLists: storageStruct( new StorageBufferAttribute( 1, 1 ), slotListsStruct ),
			materialSortIndices: storage( new StorageBufferAttribute( 1, 1 ), 'uint' ).toReadOnly(),

			globalId: globalId,
		};

		const sampleTrianglePointFn = contextProxyFn( 'bvhData.fns.sampleTrianglePoint' );
		const getSurfaceRecordFn = contextProxyFn( 'shadingModel.fns.getSurfaceRecord' );
		const bsdfSampleFn = contextProxyFn( 'shadingModel.fns.bsdfSample' );
		const bsdfEvalPdfFn = contextProxyFn( 'shadingModel.fns.bsdfEvalPdf' );
		const getMaterialMediumFn = contextProxyFn( 'shadingModel.fns.getMaterialMedium' );
		const applyDispersionFn = contextProxyFn( 'shadingModel.fns.applyDispersion' );
		const isAuxSurfaceFn = contextProxyFn( 'shadingModel.fns.isAuxSurface' );
		const isMatteFn = contextProxyFn( 'shadingModel.fns.isMatte' );
		const getReflectanceFn = contextProxyFn( 'shadingModel.fns.getReflectance' );
		const objectsStorage = contextProxy( 'bvhData.storage.objects' );

		const filterGlossy = contextProxy( 'filterGlossy' );
		const maxBounces = contextProxy( 'maxBounces' );
		const maxTransparentBounces = contextProxy( 'maxTransparentBounces' );
		const maxDiffuseBounces = contextProxy( 'maxDiffuseBounces' );
		const maxGlossyBounces = contextProxy( 'maxGlossyBounces' );
		const maxTransmissiveBounces = contextProxy( 'maxTransmissiveBounces' );
		const maxFogBounces = contextProxy( 'maxFogBounces' );

		// Queues the NEE shadow ray toward the light LogicKernel selected, from the hit point and its normal ( zero in
		// fog ), and returns its index in the queue. A whole struct is written to the buffer, which Safari needs
		const queueShadowRayFn = wgslTagFn/* wgsl */`
			fn queueShadowRay( input: ${ rayDataStruct }, hitPoint: vec3f, hitNormal: vec3f ) -> i32 {

				var shadowRay: ${ rayStruct };
				${ getShadowRayFn }( hitPoint, hitNormal, input.lightDirection, input.lightDist, &shadowRay );

				var queuedRay: ${ queuedShadowRayStruct };
				queuedRay.origin = shadowRay.origin;
				queuedRay.direction = shadowRay.direction;
				queuedRay.maxDist = shadowRay.maxDist;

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

				var scatterDist = 0.0;
				${ ifFeature( 'FOG' )/* wgsl */`
					let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
					${ rngInit }( ${ params.globalSeed }, indexUV, input.sampleIndex, rngIndex );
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

		const addSubsurfaceBounces = ifFeature( 'SUBSURFACE' )/* wgsl */`+ input.subsurfaceBounces`;

		const fn = wgslTagFn/* wgsl */`

			fn compute(
				globalSeed: u32,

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
					index = ${ params.materialSortIndices }[ globalId.x ];
				` }

				// add the slot to the traced list for the next pass
				let tracedIndex = atomicAdd( &${ params.slotLists }.tracedLength, 1u );
				${ params.slotLists }.slots[ ${ TRACED_LIST }u * listStride + tracedIndex ] = index;

				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let input = ${ params.rayDataStorage }[ index ];
				var isWalking = false;
				${ ifFeature( 'SUBSURFACE' )/* wgsl */`
					isWalking = input.walkPending != 0u;
				` }
				if ( ! isWalking ) {

					// evaluate the vertex staged by LogicKernel. Paths still walking a medium have none
					let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
					${ rngInit }( globalSeed, indexUV, input.sampleIndex, input.hit.bounce + input.alphaDepth ${ addSubsurfaceBounces } );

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
					var emission = vec3f( 0.0 );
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
							lightEvalPdf = ${ henyeyGreensteinPdfFn }( dot( input.direction, input.lightDirection ), medium.anisotropy );
							lightEvalColor = vec3f( lightEvalPdf );
							scatterRec.direction = ${ sampleHenyeyGreensteinFn }( input.direction, medium.anisotropy, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DIRECTION } ) );
							scatterRec.pdf = ${ henyeyGreensteinPdfFn }( dot( input.direction, scatterRec.direction ), medium.anisotropy );
							scatterRec.color = vec3f( scatterRec.pdf );
							isTerminated = input.fogBounces >= ${ maxFogBounces };
							rayDataStorage[ index ].fogBounces = input.fogBounces + 1u;
							rayDataStorage[ index ].fogScatter = 0u;

						} else
					` } {

						let objectInfo = ${ objectsStorage }[ u32( input.hit.objectIndex ) ];

						var vertexData = ${ sampleTrianglePointFn }( input.hit.barycoord, input.hit.indices, objectInfo.attributesOffset );
						vertexData.normal = normalize( transpose( objectInfo.inverseMatrixWorld ) * vec4f( vertexData.normal.xyz, 0.0 ) );
						vertexData.tangent = vec4f( ( objectInfo.matrixWorld * vec4f( vertexData.tangent.xyz, 0.0 ) ).xyz, vertexData.tangent.w );
						vertexData.position = ( objectInfo.matrixWorld * vec4f( vertexData.position, 1.0 ) ).xyz;

						let view = - input.direction;

						// blur glossy surfaces after low-probability bounces to suppress fireflies,
						// from the Cycles "filter glossy" approach in integrator/surface_shader.h
						let blurRoughness = sqrt( clamp( 1.0 - ${ filterGlossy } * input.minPdf, 0.0, 1.0 ) ) * 0.5;

						var surface = ${ getSurfaceRecordFn }( objectInfo.materialIndex, objectInfo.color, vertexData, input.hit, view, blurRoughness );
						${ ifMedium/* wgsl */`
							let materialMedium = ${ getMaterialMediumFn }( objectInfo.materialIndex );
						` }

						// a matte surface hit by the camera ray renders as a fully transparent, behind the lights its
						// segment passed, which stay opaque: at this point the result holds only those light hits
						let isMatte = ${ isMatteFn }( surface ) && input.hit.bounce == 0u;
						if ( isMatte ) {

							rayDataStorage[ index ].resultColor = vec4f( input.resultColor.rgb, select( 0.0, 1.0, input.cameraHitLight != 0u ) );
							rayDataStorage[ index ].throughputColor = vec3f( 0.0 );
							rayDataStorage[ index ].emission = vec3f( 0.0 );
							rayDataStorage[ index ].lightPdf = 0.0;
							rayDataStorage[ index ].shadowRayIntersectionIndex = - 1;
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
								rayDataStorage[ index ].emission = vec3f( 0.0 );
								rayDataStorage[ index ].lightPdf = 0.0;
								rayDataStorage[ index ].shadowRayIntersectionIndex = - 1;
								return;

							}

							${ ifFeature( 'FOG' )/* wgsl */`
								if ( materialMedium.fogVolume ) {

									var stack = medium.stack;
									if ( input.hit.side > 0.0 ) {

										${ addToMediumStackFn }( &stack, objectInfo.materialIndex );

									} else {

										${ removeFromMediumStackFn }( &stack, objectInfo.materialIndex );

									}

									// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
									medium = ${ getCombinedMediumFn }( stack );
									${ params.rayDataStorage }[ index ].medium = medium;

								}
							` }

							let alphaOrigin = ${ offsetRayOriginFunc }( vertexData.position.xyz, input.direction, input.hit.normal );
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
								let maxDist = max( input.maxDist - input.hit.dist, 0.0 );
								${ queueRayFn }(
									index, input, alphaOrigin, input.direction, input.hit.bounce + input.alphaDepth + 1u ${ addSubsurfaceBounces },
									maxDist, throughputColor, input.isCameraPath,
								);
								rayDataStorage[ index ].rayStart = input.rayStart + input.hit.dist;
								rayDataStorage[ index ].maxDist = maxDist;

							}

							// the surface is skipped, so no scatter or emission is staged for LogicKernel.
							// "pdf" is left alone so the previous scatter still weights the forward MIS,
							// and "bsdf" matches it so applying the scatter leaves the throughput as is.
							rayDataStorage[ index ].alphaDepth = input.alphaDepth + 1u;
							rayDataStorage[ index ].emission = vec3f( 0.0 );
							rayDataStorage[ index ].scatterColor = vec3f( input.scatterPdf );
							rayDataStorage[ index ].lightPdf = 0.0;
							rayDataStorage[ index ].shadowRayIntersectionIndex = - 1;
							return;

						}

						// apply the hero wavelength to dispersive surfaces, folding the spectral weight
						// into the throughput at the path's first dispersive interaction
						${ ifFeature( 'TRANSMISSION' )/* wgsl */`
							let wavelength = abs( input.dispersionWavelength );
							if ( ${ applyDispersionFn }( &surface, wavelength ) && input.dispersionWavelength < 0.0 ) {

								rayDataStorage[ index ].dispersionWavelength = wavelength;
								throughputColor *= ${ dispersionColorWeightFunc }( wavelength );
								rayDataStorage[ index ].throughputColor = throughputColor;

							}
						` }

						// emission, resolved by LogicKernel
						emission = surface.emission * input.emissionWeight;

						// end the path with the light cached at the surface, or let LightCacheKernel store the light it finds from here on
						${ ifLightCache/* wgsl */`
							let reflectance = ${ getReflectanceFn }( surface, view );
							if ( any( reflectance > vec3f( 0.0 ) ) ) {

								// LightCacheKernel passes the cached light in these fields, with an alpha of 0 for none
								let cachedLight = vec4f( input.lightEvalColor, input.lightEvalPdf );
								if ( cachedLight.a > 0.0 ) {

									// the denoiser's albedo and normal, if no surface before this one filled them
									if ( unpack4x8unorm( input.auxAlbedo ).a == 0.0 ) {

										rayDataStorage[ index ].auxAlbedo = pack4x8unorm( vec4f( saturate( throughputColor * surface.color ), 1.0 ) );
										rayDataStorage[ index ].auxNormal = pack4x8snorm( vec4f( surface.normal, 0.0 ) );

									}

									// a zeroed pdf terminates the path
									rayDataStorage[ index ].emission = emission + reflectance * cachedLight.rgb / PI;
									rayDataStorage[ index ].scatterPdf = 0.0;
									rayDataStorage[ index ].hit.bounce = input.hit.bounce + 1u;
									rayDataStorage[ index ].lightPdf = 0.0;
									rayDataStorage[ index ].shadowRayIntersectionIndex = - 1;
									return;

								}

								rayDataStorage[ index ].cacheReflectance = pack4x8unorm( vec4f( sqrt( reflectance ), 1.0 ) );

							}
						` }

						// the previous vertex's light sample already passed a surface hidden from shadow rays, so this one
						// skips lights behind it. Camera rays have no previous light sample
						var isMISWeighted = input.hit.bounce > 0u;
						${ ifFeature( 'SUBSURFACE' )/* wgsl */`
							isMISWeighted = isMISWeighted && input.mediumScattered == 0u;
						` }
						let isShadowHidden = isMISWeighted && objectInfo.visibleToShadowRays == 0u;
						let skipsLight = isShadowHidden && dot( input.lightDirection, input.hit.normal ) < 0.0;

						// evaluate the bsdf toward the light LogicKernel selected. The light pdf is 0 if NEE is disabled
						if ( input.lightPdf > 0.0 && ! skipsLight ) {

							let evalRec = ${ bsdfEvalPdfFn }( input.hit, surface, view, input.lightDirection );
							lightEvalColor = evalRec.color;
							lightEvalPdf = evalRec.pdf;
							shadowHitPoint = vertexData.position.xyz;
							shadowHitNormal = input.hit.normal;
							${ ifMedium/* wgsl */`
								shadowStack = ${ getShadowMediumStackFn }(
									medium.stack, objectInfo.materialIndex, input.hit.side, ! materialMedium.volume,
									input.direction, input.lightDirection, input.hit.normal,
								);
							` }

						}

						// sample the next bounce direction
						scatterRec = ${ bsdfSampleFn }( input.hit, surface, view );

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
								if ( input.hit.side > 0.0 ) {

									${ addToMediumStackFn }( &stack, objectInfo.materialIndex );

								} else {

									${ removeFromMediumStackFn }( &stack, objectInfo.materialIndex );

								}

								// a subsurface volume isn't on the stack, refracting into one starts a walk through it
								medium = ${ getCombinedMediumFn }( stack );
								if ( input.hit.side > 0.0 && ${ isSubsurfaceMaterialFn }( objectInfo.materialIndex ) ) {

									medium = ${ getSubsurfaceMediumFn }( objectInfo.materialIndex );
									medium.stack = stack;

								}

								// a whole struct is written to the buffer, not through the pointer alias, which Safari fails to compile
								${ params.rayDataStorage }[ index ].medium = medium;

							}
						` }

						bounceOrigin = ${ offsetRayOriginFunc }( vertexData.position.xyz, scatterRec.direction, input.hit.normal );

					}

					// decide termination now so finished paths skip the bounce trace entirely - a
					// zeroed pdf reads as a terminating scatter in LogicKernel, which still resolves
					// the vertex's emission and NEE before freeing the slot
					let newBounce = input.hit.bounce + 1u;
					isTerminated = isTerminated || newBounce >= ${ maxBounces };

					// Russian roulette from the second vertex on, as in Cycles' path_state_continuation_probability
					if ( ! isTerminated && input.hit.bounce >= 1u ) {

						let rrThroughput = throughputColor * scatterRec.color / scatterRec.pdf;
						let rrProb = saturate( sqrt( max( max( rrThroughput.r, rrThroughput.g ), rrThroughput.b ) ) );
						isTerminated = rrProb <= 0.0 || ${ rand1 }( ${ RNG_INDEX_RUSSIAN_ROULETTE } ) > rrProb;
						if ( ! isTerminated ) {

							// fold the survival boost into the scatter color so LogicKernel's
							// throughput update applies it without a separate division
							scatterRec.color /= rrProb;

						}

					}

					// Write the ray storage content here since things like the emissive value is read
					// in the logic kernel on the subsequent frame.
					rayDataStorage[ index ].scatterColor = scatterRec.color;
					rayDataStorage[ index ].scatterPdf = select( scatterRec.pdf, 0.0, isTerminated );
					rayDataStorage[ index ].misPdf = select( scatterRec.pdf, input.misPdf, keepsScatterPdf );
					rayDataStorage[ index ].misOrigin = select( bounceOrigin, input.misOrigin, keepsScatterPdf );
					rayDataStorage[ index ].minPdf = minPdf;
					rayDataStorage[ index ].isCameraPath = isCameraPath;
					rayDataStorage[ index ].emission = emission;
					rayDataStorage[ index ].hit.bounce = newBounce;
					rayDataStorage[ index ].bounceCounts = bounceCounts;
					${ ifFeature( 'SUBSURFACE' )/* wgsl */`
						rayDataStorage[ index ].mediumScattered = 0u;
					` }

					// the NEE shadow ray below still resolves the vertex's direct light, so only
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
								index, input, bounceOrigin, scatterRec.direction, newBounce + input.alphaDepth ${ addSubsurfaceBounces },
								0.0, throughputColor * scatterRec.color / scatterRec.pdf, isCameraPath,
							);

						}

					}

					// enqueue the shadow ray toward the light LogicKernel selected
					if ( input.lightPdf > 0.0 && lightEvalPdf > 0.0 ) {

						rayDataStorage[ index ].lightEvalColor = lightEvalColor;
						rayDataStorage[ index ].lightEvalPdf = lightEvalPdf;

						let shadowIndex = ${ queueShadowRayFn }( input, shadowHitPoint, shadowHitNormal );
						rayDataStorage[ index ].shadowRayIntersectionIndex = shadowIndex;
						${ ifMedium/* wgsl */`
							let shadowRays = &${ params.shadowRayQueue }.rays;
							shadowRays[ shadowIndex ].mediumDepth = ${ getShadowMediumDepthFn }( shadowStack, shadowRays[ shadowIndex ].maxDist );
						` }

					} else {

						rayDataStorage[ index ].lightPdf = 0.0;
						rayDataStorage[ index ].shadowRayIntersectionIndex = - 1;

					}

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
