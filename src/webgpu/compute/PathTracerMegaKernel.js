import { DataTexture, Vector2 } from 'three/webgpu';
import { ComputeKernel } from './ComputeKernel.js';
import { createAuxTarget, createOutputTarget, createSampleCountTarget } from './targets.js';
import { texture, sampler, uniform, globalId, textureStore } from 'three/tsl';
import { blendAuxFn, AUX_LAYERS } from '../nodes/auxiliary.wgsl.js';
import { rngInit, rngNextBounce, rand1, rand2, rand4, RNG_INDEX_RAY_JITTER, RNG_INDEX_BACKGROUND_SAMPLE, RNG_INDEX_DIRECT_LIGHT_SAMPLE, RNG_INDEX_RUSSIAN_ROULETTE, RNG_INDEX_DISPERSION_WAVELENGTH, RNG_INDEX_ALPHA_TEST, RNG_INDEX_MEDIUM_DISTANCE, RNG_INDEX_MEDIUM_DIRECTION } from '../nodes/random.wgsl.js';
import { misHeuristicFn, weightedAlphaBlendFn, sampleHenyeyGreensteinFn, henyeyGreensteinPdfFn } from '../nodes/sampling.wgsl.js';
import {
	mediumStackStruct, addToMediumStackFn, removeFromMediumStackFn, getCombinedMediumFn, getSubsurfaceMediumFn, isSubsurfaceMaterialFn,
	getEmptyMediumStackFn, getMediumStackAtPointFn, getShadowMediumStackFn, getShadowMediumDepthFn, getShadowTransmittanceFn, sampleFogDistanceFn,
	getMediumSegmentWeightFn, walkMediumStepFn, MEDIUM_WALK_SURFACE, MEDIUM_WALK_TERMINATED,
} from '../nodes/medium.wgsl.js';
import { contextProxy, contextProxyFn, wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';
import { clampPathContributionFunc, isTerminatingScatterFunc, offsetRayOriginFunc } from '../nodes/utils.wgsl.js';
import {
	lightRecordStruct, hitRecordStruct, materialMediumStruct, scatterRecordStruct, lightCacheRecordStruct,
	SCATTER_TRANSMISSION, MAX_CACHE_SURFACES, MIN_CACHE_WEIGHT,
} from '../nodes/structs.wgsl.js';
import { countBounceFn } from '../nodes/bounceCounts.wgsl.js';
import { startCameraPathFn } from '../nodes/camera.wgsl.js';
import { ifFeature, ifCameraSurface, ifLightCache } from '../nodes/features.js';
import { LIGHT_FAR_DISTANCE, getShadowRayFn } from '../nodes/lights.wgsl.js';
import { dispersionColorWeightFunc, sampleDispersionWavelengthFunc } from '../nodes/material.wgsl.js';
import { TRANSMISSIVE_BACKGROUND_ENVIRONMENT, TRANSMISSIVE_BACKGROUND_TRANSPARENT, SAMPLE_COUNT_MASK, SAMPLE_DISPATCHED_FLAG } from '../constants.js';

export class PathTracerMegaKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			// targets
			outputTarget: textureStore( createOutputTarget() ).toReadWrite(),
			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadWrite(),

			// tiles
			offset: uniform( new Vector2() ),
			tileSize: uniform( new Vector2() ),

			// settings
			globalSeed: uniform( 0, 'uint' ),

			accumulateAux: uniform( 0, 'uint' ),

			// the per pixel first hit albedo and normal, as running means like the color
			auxTarget: textureStore( createAuxTarget() ).toReadWrite(),

			textures: texture( new DataTexture() ),
			textureSampler: sampler( new DataTexture() ),

			// compute variables
			globalId: globalId,
		};

		const raycastOutput = contextProxy( 'bvhData.fns.raycastFirstHit.outputType' );
		const raycastFirstHitFn = contextProxyFn( 'bvhData.fns.raycastFirstHit' );
		const raycastShadowFn = contextProxyFn( 'bvhData.fns.raycastShadow' );
		const sampleTrianglePointFn = contextProxyFn( 'bvhData.fns.sampleTrianglePoint' );
		const surfaceRecordStruct = contextProxy( 'shadingModel.structs.surfaceRecord' );
		const getSurfaceRecordFn = contextProxyFn( 'shadingModel.fns.getSurfaceRecord' );
		const initSurfaceRecordFn = contextProxyFn( 'shadingModel.fns.initSurfaceRecord' );
		const bsdfSampleFn = contextProxyFn( 'shadingModel.fns.bsdfSample' );
		const bsdfEvalPdfFn = contextProxyFn( 'shadingModel.fns.bsdfEvalPdf' );
		const getMaterialMediumFn = contextProxyFn( 'shadingModel.fns.getMaterialMedium' );
		const applyDispersionFn = contextProxyFn( 'shadingModel.fns.applyDispersion' );
		const isAuxSurfaceFn = contextProxyFn( 'shadingModel.fns.isAuxSurface' );
		const isMatteFn = contextProxyFn( 'shadingModel.fns.isMatte' );
		const getReflectanceFn = contextProxyFn( 'shadingModel.fns.getReflectance' );
		const getCachedLightFn = contextProxyFn( 'lightCache.fns.getLight' );
		const getCacheCellFn = contextProxyFn( 'lightCache.fns.getCell' );
		const addCachedLightFn = contextProxyFn( 'lightCache.fns.addLight' );
		const objectsStorage = contextProxy( 'bvhData.storage.objects' );

		// environment resources
		const getEnvTotalSum = contextProxy( 'lightsInfo.envInfo.getTotalSum' );
		const envIntensityNode = contextProxy( 'lightsInfo.envInfo.intensityNode' );
		const sampleEnvColor = contextProxy( 'lightsInfo.envInfo.sampleColor' );
		const getEnvDirPdf = contextProxy( 'lightsInfo.envInfo.getDirPdf' );
		const sampleBackground = contextProxy( 'backgroundInfo.sampleColor' );

		const misEnabled = contextProxy( 'misEnabled' );
		const transmissiveBackground = contextProxy( 'transmissiveBackground' );
		const filterGlossy = contextProxy( 'filterGlossy' );
		const maxBounces = contextProxy( 'maxBounces' );
		const maxTransparentBounces = contextProxy( 'maxTransparentBounces' );
		const maxDiffuseBounces = contextProxy( 'maxDiffuseBounces' );
		const maxGlossyBounces = contextProxy( 'maxGlossyBounces' );
		const maxTransmissiveBounces = contextProxy( 'maxTransmissiveBounces' );
		const maxSubsurfaceBounces = contextProxy( 'maxSubsurfaceBounces' );
		const maxFogBounces = contextProxy( 'maxFogBounces' );
		const maxSamples = contextProxy( 'maxSamples' );
		const cameraInVolume = contextProxy( 'cameraInVolume' );

		// analytic scene lights pulled off the lightsInfo provider ( LightsInfoNode )
		const getUnshadowedLightFn = contextProxyFn( 'lightsInfo.getUnshadowedLight' );
		const getDirectLightFn = contextProxyFn( 'lightsInfo.getDirectLight' );
		const getLightHitsFn = contextProxyFn( 'lightsInfo.getLightHits' );
		const getEnvironmentPdfFn = contextProxyFn( 'lightsInfo.getEnvironmentPdf' );
		const getEmissiveHitWeightFn = contextProxyFn( 'lightsInfo.getEmissiveHitWeight' );
		const sampleLightFn = contextProxyFn( 'lightsInfo.sampleLight' );

		// Returns the light a light sample adds at a path vertex, given the vertex evaluated toward the light: the
		// shadow ray the wavefront queues, traces and resolves, from the hit point and its normal ( zero in fog ) in
		// the given media
		const getLightContributionFn = wgslTagFn/* wgsl */`
			fn getLightContribution(
				lightRec: ${ lightRecordStruct }, evalColor: vec3f, evalPdf: f32, hitPoint: vec3f, hitNormal: vec3f, stack: ${ mediumStackStruct },
				throughput: vec3f, bounce: u32,
			) -> vec3f {

				if ( evalPdf <= 0.0 ) {

					return vec3f( 0.0 );

				}

				// the shadow ray toward the light
				var shadowRay: ${ rayStruct };
				${ getShadowRayFn }( hitPoint, hitNormal, lightRec.direction, lightRec.dist, &shadowRay );
				let mediumDepth = ${ getShadowMediumDepthFn }( stack, shadowRay.maxDist );

				// opaque occlusion, and the light let through by the partially transparent surfaces and the volumes passed
				var shadowHit: ${ raycastOutput };
				let occluded = ${ raycastShadowFn }( shadowRay, &shadowHit );
				let transmittance = ${ getShadowTransmittanceFn }( mediumDepth + shadowHit.fogDepth, shadowHit.occlusion );
				if ( occluded ) {

					return vec3f( 0.0 );

				}

				let light = ${ getUnshadowedLightFn }(
					lightRec.pdf, lightRec.emission, lightRec.lightType, evalColor, evalPdf,
					throughput, bounce + 1u, ${ maxBounces },
				);
				return ${ getDirectLightFn }( light, transmittance, shadowHit.skippedOcclusion, bounce + 1u );

			}
		`;

		const shader = wgslTagFn/* wgsl */`

			fn compute(

				// indices and target
				globalId: vec3u,

				// tiles
				offset: vec2u,
				tileSize: vec2u,

				// settings
				globalSeed: u32,

				accumulateAux: u32,

			) -> void {

				// make sure we don't bleed over the edge of our tile
				if ( globalId.x >= tileSize.x || globalId.y >= tileSize.y ) {

					return;

				}

				// to screen coordinates
				let indexUV = offset + globalId.xy;
				let targetDimensions = textureDimensions( ${ params.outputTarget } );
				if ( indexUV.x >= targetDimensions.x || indexUV.y >= targetDimensions.y ) {

					return;

				}

				// skip the pixel once it has hit the sample limit
				let sampleCount = textureLoad( ${ params.sampleCountTarget }, indexUV ).r & ${ SAMPLE_COUNT_MASK }u;
				if ( ${ maxSamples } != 0u && sampleCount >= ${ maxSamples } ) {

					return;

				}

				// the sample count indexes the pixel's sequence, as in the wavefront, and the global seed gives each render its own
				${ rngInit }( globalSeed, indexUV.xy, sampleCount, 0 );

				// scene ray
				var ray: ${ rayStruct };
				var faceNormal: vec3f;
				if ( ! ${ startCameraPathFn }( indexUV, ${ rand2 }( ${ RNG_INDEX_RAY_JITTER } ), vec2f( targetDimensions ), &ray, &faceNormal ) ) {

					// a declined pixel never takes a sample, so with a cap it counts as finished
					if ( ${ maxSamples } != 0u ) {

						textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ${ maxSamples } ) );

					}

					return;

				}

				ray.direction = normalize( ray.direction );

				// CameraRayKernel
				// path state
				var resultColor = vec4f( 0, 0, 0, 1 );
				var throughputColor = vec3f( 1.0 );
				var scatterPdf = 1.0;
				var minPdf = 1.0;
				var isCameraPath = true;

				// where the scatter "scatterPdf" is from left
				var misOrigin = ray.origin;

				// alpha pass throughs move the traversal start, "rayStart" along the ray, and keep the origin for MIS
				var alphaDepth = 0u;
				var rayStart = 0.0;
				var maxDist = ray.maxDist;
				var traceOrigin = ray.origin;

				// negative until the first dispersive hit applies its weight
				${ ifFeature( 'TRANSMISSION' )/* wgsl */`
					var dispersionWavelength = - ${ sampleDispersionWavelengthFunc }( ${ rand1 }( ${ RNG_INDEX_DISPERSION_WAVELENGTH } ) );
				` }

				// scatter events in subsurface walks and fog, counted apart from bounces
				var subsurfaceBounces = 0u;
				var fogBounces = 0u;

				// the diffuse, glossy and transmission bounces taken, for their own limits
				var bounceCounts = 0u;

				// set after a subsurface scatter, where no light is sampled
				var mediumScattered = false;

				// the medium the camera ray starts in
				var cameraStack = ${ getEmptyMediumStackFn }();
				if ( ${ cameraInVolume } != 0u ) {

					cameraStack = ${ getMediumStackAtPointFn }( ray.origin );

				}

				var medium = ${ getCombinedMediumFn }( cameraStack );

				// added last, a camera miss overwrites the pixel with the background
				var lightHitColor = vec3f( 0.0 );
				var cameraHitLight = false;

				// the denoiser's albedo and normal, from the first scatter, or the last mirror or transmission hit
				var auxFound = false;
				var auxAlbedo = vec3f( 0.0 );
				var auxNormal = vec3f( 0.0 );

				// the surfaces to store light at in the light cache once the path finishes
				${ ifLightCache/* wgsl */`
					var cacheRecords: array<${ lightCacheRecordStruct }, ${ MAX_CACHE_SURFACES }>;
					var cacheRecordCount = 0u;
				` }

				for ( var bounce = 0u; bounce < ${ maxBounces }; bounce ++ ) {

					// TraceRayKernel
					// trace the queued segment, in fog up to a sampled scatter distance as "queueRay" does
					var traceRay = Ray( traceOrigin, ray.direction, 0.0 );
					// the records declared in this loop are initialized explicitly: Chrome on Linux keeps a struct's values from the
					// previous iteration instead of zeroing it, and a stale hit would cull every surface farther than it
					var hitResult = ${ raycastOutput }();
					var didHitSurface = false;
					var scatterDist = 0.0;
					${ ifCameraSurface/* wgsl */`
						if ( bounce == 0u ) {

							// the path starts on a surface
							didHitSurface = true;
							hitResult.side = 1.0;

						} else
					` } if ( medium.subsurface == 0u ) {

						${ ifFeature( 'FOG' )/* wgsl */`
							scatterDist = ${ sampleFogDistanceFn }( medium, throughputColor, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DISTANCE } ) );
						` }
						traceRay.maxDist = select( maxDist, select( scatterDist, min( maxDist, scatterDist ), maxDist > 0.0 ), scatterDist > 0.0 );
						didHitSurface = ${ raycastFirstHitFn }( traceRay, isCameraPath, &hitResult );

					}

					// SubsurfaceKernel
					// walk a path inside a subsurface medium, scatter by scatter, until it reaches a surface or ends
					if ( medium.subsurface != 0u ) {

						var isWalkTerminated = false;
						loop {

							var stepWeight = vec3f( 0.0 );
							let walkStep = ${ walkMediumStepFn }(
								medium, throughputColor, ${ maxSubsurfaceBounces },
								&traceRay, isCameraPath, &hitResult, &stepWeight, &subsurfaceBounces,
							);
							throughputColor *= stepWeight;

							if ( walkStep == ${ MEDIUM_WALK_SURFACE }u ) {

								didHitSurface = hitResult.didHit;
								break;

							} else if ( walkStep == ${ MEDIUM_WALK_TERMINATED }u ) {

								isWalkTerminated = true;
								break;

							}

							mediumScattered = true;
							isCameraPath = false;
							${ rngNextBounce }();

						}

						if ( isWalkTerminated ) {

							break;

						}

						// the walk ends with a segment from its last scatter
						ray.origin = traceRay.origin;
						ray.direction = traceRay.direction;
						rayStart = 0.0;
						traceOrigin = ray.origin;

					}

					// LogicKernel
					let surfaceDist = select( ${ LIGHT_FAR_DISTANCE }, hitResult.dist, didHitSurface );

					// the segment's medium weight. In fog it scatters at its sampled distance unless a surface is nearer
					throughputColor *= ${ getMediumSegmentWeightFn }( medium, throughputColor, scatterDist, surfaceDist );
					var segmentDist = surfaceDist;
					var didHit = didHitSurface;
					${ ifFeature( 'FOG' )/* wgsl */`
						let isFogScatter = scatterDist > 0.0 && scatterDist < surfaceDist;
						segmentDist = select( surfaceDist, scatterDist, isFogScatter );
						didHit = didHitSurface || isFogScatter;
					` }

					// MIS against the light sampling at the previous vertex. None for camera segments or subsurface scatters
					let isMISWeighted = ${ misEnabled } != 0u && bounce > 0u && ! mediumScattered;

					// area lights crossed along the segment
					let segmentLightHits = ${ getLightHitsFn }( ray.origin, ray.direction, rayStart, rayStart + segmentDist, throughputColor, scatterPdf, isMISWeighted, bounce, misOrigin );
					lightHitColor += segmentLightHits.rgb;
					cameraHitLight = cameraHitLight || ( bounce == 0u && segmentLightHits.a > 0.0 );

					// next event estimation. The vertex below evaluates the bsdf or phase function toward the light. A fog
					// scatter has no surface, its position is measured along the ray from the origin
					var position = traceOrigin + ray.direction * segmentDist;
					${ ifFeature( 'FOG' )/* wgsl */`
						if ( isFogScatter ) {

							position = ray.origin + ray.direction * ( rayStart + scatterDist );

						}
					` }

					// the MIS weight of the hit's emission against sampling it as a light from the previous vertex
					var emissionWeight = 1.0;
					if ( isMISWeighted && didHitSurface ) {

						emissionWeight = ${ getEmissiveHitWeightFn }( misOrigin, position, hitResult.normal, hitResult.objectIndex, hitResult.indices.w, scatterPdf );

					}

					var lightRec = ${ lightRecordStruct }();
					if ( didHit ) {

						if ( ${ misEnabled } != 0u ) {

							lightRec = ${ sampleLightFn }( position, ${ rand4 }( ${ RNG_INDEX_DIRECT_LIGHT_SAMPLE } ) );

						}

					} else {

						// escaped: the environment, or the background for camera segments and fully transmissive paths
						if ( bounce > 0u && ! isCameraPath ) {

							var misWeight = 1.0;
							if ( isMISWeighted ) {

								// weighted against the light sampling choosing the environment
								let envPdf = ${ getEnvironmentPdfFn }( misOrigin, ray.direction );
								misWeight = select( 1.0, ${ misHeuristicFn }( scatterPdf, envPdf ), envPdf > 0.0 );

							}

							let environment = ${ sampleEnvColor }( ray.direction ).rgb * throughputColor * misWeight;
							let environmentLight = ${ clampPathContributionFunc }( environment, bounce );
							resultColor += vec4f( environmentLight, 0.0 );

						} else {

							// the background, blended by the transmissive background mode
							let rng = ${ rand2 }( ${ RNG_INDEX_BACKGROUND_SAMPLE } );
							let bg = ${ sampleBackground }( ray.direction, rng );
							if ( bounce == 0u ) {

								// camera ray
								let background = ${ clampPathContributionFunc }( bg.a * bg.rgb, bounce );
								resultColor = vec4f( background, bg.a );

							} else {

								// seen through transmissive surfaces
								let env = ${ sampleEnvColor }( ray.direction );
								let avg = saturate( dot( throughputColor, vec3f( 1.0 / 3.0 ) ) );
								let transparency = ( 1.0 - bg.a ) * avg;

								var misWeight = 1.0;
								if ( ${ misEnabled } != 0u && ${ getEnvTotalSum }() > 0.0 && ${ envIntensityNode } > 0.0 ) {

									let envPdf = ${ getEnvDirPdf }( ray.direction );
									misWeight = ${ misHeuristicFn }( scatterPdf, envPdf );

								}

								if ( ${ transmissiveBackground } == ${ TRANSMISSIVE_BACKGROUND_ENVIRONMENT }u ) {

									// display the env map through transmissive surfaces
									let background = ${ clampPathContributionFunc }( env.rgb * throughputColor * misWeight, bounce );
									resultColor = vec4f(
										resultColor.rgb + background,
										1.0,
									);

								} else if ( ${ transmissiveBackground } == ${ TRANSMISSIVE_BACKGROUND_TRANSPARENT }u ) {

									// fade the background by the throughput color average
									let background = ${ clampPathContributionFunc }( bg.a * bg.rgb * throughputColor * misWeight, bounce );
									resultColor = vec4f(
										resultColor.rgb + background,
										1.0 - transparency,
									);

								} else {

									// fade the background by the throughput color average, mixing in env lighting
									var light = mix( env.rgb, bg.rgb, bg.a ) * misWeight;
									let background = ${ clampPathContributionFunc }( light * throughputColor, bounce );
									resultColor = vec4f(
										resultColor.rgb + background,
										1.0 - transparency,
									);

								}

							}

						}

						break;

					}

					// MaterialKernel
					// the vertex: its light evaluation, next direction, and where the bounce and shadow rays start. The shadow
					// ray leaves the hit point, offset off the surface along its normal, which stays zero in fog
					var scatterRec = ${ scatterRecordStruct }();
					var lightEvalColor = vec3f( 0.0 );
					var lightEvalPdf = 0.0;
					var bounceOrigin = position;
					var shadowHitPoint = position;
					var shadowHitNormal = vec3f( 0.0 );
					var shadowStack = medium.stack;
					var keepsScatterPdf = false;
					var emission = vec3f( 0.0 );
					var isTerminated = false;

					// the hit as staged by the wavefront. A fog scatter has no surface
					var hit = ${ hitRecordStruct }();
					hit.bounce = bounce;

					// without fog the surface branch below is a plain block
					${ ifFeature( 'FOG' )/* wgsl */`
						if ( isFogScatter ) {

							// a fog scatter. The phase function is its own pdf. Out of fog bounces the path ends here
							lightEvalPdf = ${ henyeyGreensteinPdfFn }( dot( ray.direction, lightRec.direction ), medium.anisotropy );
							lightEvalColor = vec3f( lightEvalPdf );
							scatterRec.direction = ${ sampleHenyeyGreensteinFn }( ray.direction, medium.anisotropy, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DIRECTION } ) );
							scatterRec.pdf = ${ henyeyGreensteinPdfFn }( dot( ray.direction, scatterRec.direction ), medium.anisotropy );
							scatterRec.color = vec3f( scatterRec.pdf );
							isTerminated = fogBounces >= ${ maxFogBounces };
							isCameraPath = false;
							fogBounces ++;

						} else
					` } {

						hit.barycoord = hitResult.barycoord;
						hit.objectIndex = i32( hitResult.objectIndex );
						hit.normal = hitResult.normal;
						hit.side = hitResult.side;
						hit.indices = hitResult.indices.xyz;
						hit.dist = hitResult.dist;

						// a whole struct, not a pointer alias, which Safari fails to compile
						let objectInfo = ${ objectsStorage }[ hit.objectIndex ];

						let view = - ray.direction;

						// blur glossy surfaces after low pdf bounces, Cycles' filter glossy
						let blurRoughness = sqrt( clamp( 1.0 - ${ filterGlossy } * minPdf, 0.0, 1.0 ) ) * 0.5;

						var hitPoint = vec3f( 0.0 );
						var surface = ${ surfaceRecordStruct }();
						var materialMedium = ${ materialMediumStruct }();
						${ ifCameraSurface/* wgsl */`
							if ( bounce == 0u ) {

								// a white surface. The color cancels the divide by PI in diffuse shading
								// TODO: this color only suits lightmaps. The camera should set it, as the path's starting throughput
								hitPoint = ray.origin;
								hit.normal = faceNormal;
								surface = ${ initSurfaceRecordFn }( view, faceNormal );
								surface.color = vec3f( PI );

							} else
						` } {

							var vertexData = ${ sampleTrianglePointFn }( hit.barycoord, hit.indices, objectInfo.attributesOffset );
							vertexData.normal = normalize( transpose( objectInfo.inverseMatrixWorld ) * vec4f( vertexData.normal.xyz, 0.0 ) );
							vertexData.tangent = vec4f( ( objectInfo.matrixWorld * vec4f( vertexData.tangent.xyz, 0.0 ) ).xyz, vertexData.tangent.w );
							vertexData.position = ( objectInfo.matrixWorld * vec4f( vertexData.position, 1.0 ) ).xyz;

							hitPoint = vertexData.position.xyz;
							surface = ${ getSurfaceRecordFn }( objectInfo.materialIndex, objectInfo.color, vertexData, hit, view, blurRoughness );
							materialMedium = ${ getMaterialMediumFn }( objectInfo.materialIndex );

						}

						// a matte surface hit by the camera renders transparent. Lights passed stay, added after the loop
						let isMatte = ${ isMatteFn }( surface ) && hit.bounce == 0u;
						if ( isMatte ) {

							resultColor = vec4f( 0.0 );
							break;

						}

						// pass through partially transparent surfaces by chance, and fog boundaries always, advancing the
						// alpha depth but not the bounce
						let passesThrough = ${ ifFeature( 'FOG' )/* wgsl */`materialMedium.fogVolume ||` } ${ rand1 }( ${ RNG_INDEX_ALPHA_TEST } ) > surface.opacity;
						if ( passesThrough ) {

							// out of transparent bounces
							if ( alphaDepth >= ${ maxTransparentBounces } ) {

								break;

							}

							${ ifFeature( 'FOG' )/* wgsl */`
								if ( materialMedium.fogVolume ) {

									var stack = medium.stack;
									if ( hit.side > 0.0 ) {

										${ addToMediumStackFn }( &stack, objectInfo.materialIndex );

									} else {

										${ removeFromMediumStackFn }( &stack, objectInfo.materialIndex );

									}

									medium = ${ getCombinedMediumFn }( stack );

								}
							` }

							// restart the traversal past the surface. The ray keeps its origin
							traceOrigin = ${ offsetRayOriginFunc }( hitPoint, ray.direction, hit.normal );
							maxDist = max( maxDist - hit.dist, 0.0 );
							rayStart += hit.dist;
							alphaDepth ++;
							${ rngNextBounce }();
							bounce --;
							continue;

						}

						// dispersion, with the hero wavelength's weight applied at the first dispersive hit
						${ ifFeature( 'TRANSMISSION' )/* wgsl */`
							let wavelength = abs( dispersionWavelength );
							if ( ${ applyDispersionFn }( &surface, wavelength ) && dispersionWavelength < 0.0 ) {

								dispersionWavelength = wavelength;
								throughputColor *= ${ dispersionColorWeightFunc }( wavelength );

							}
						` }

						// emission, gathered below
						emission = surface.emission * emissionWeight;

						// end the path with the light cached at the surface, or store the light it finds from here on
						${ ifLightCache/* wgsl */`
							let reflectance = ${ getReflectanceFn }( surface, view );
							if ( any( reflectance > vec3f( 0.0 ) ) ) {

								let rayDistance = rayStart + hit.dist;
								let cachedLight = ${ getCachedLightFn }( position, hit, rayDistance, scatterPdf );
								if ( cachedLight.a > 0.0 ) {

									// the denoiser's albedo and normal, if no surface before this one filled them
									if ( ! auxFound ) {

										auxAlbedo = saturate( throughputColor * surface.color );
										auxNormal = surface.normal;

									}

									let light = emission + reflectance * cachedLight.rgb / PI;
									resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * light, bounce ), 0.0 );
									break;

								}

								// the light isn't known until the path finishes, so remember the surface until then
								let weight = throughputColor * reflectance;
								if ( cacheRecordCount < ${ MAX_CACHE_SURFACES }u && all( weight > vec3f( ${ MIN_CACHE_WEIGHT } ) ) ) {

									let cell = ${ getCacheCellFn }( position, hit );
									if ( cell != 0u ) {

										// include the surface's own emission, so subtracting "colorBefore" later keeps it out of the cache
										let emittedLight = ${ clampPathContributionFunc }( throughputColor * emission, bounce );
										cacheRecords[ cacheRecordCount ].cell = cell;
										cacheRecords[ cacheRecordCount ].weight = weight;
										cacheRecords[ cacheRecordCount ].colorBefore = resultColor.rgb + lightHitColor + emittedLight;
										cacheRecordCount ++;

									}

								}

							}
						` }

						// the previous vertex's light sample already passed a surface hidden from shadow rays, so this one
						// skips lights behind it. Camera rays have no previous light sample
						let isShadowHidden = isMISWeighted && objectInfo.visibleToShadowRays == 0u;
						if ( isShadowHidden && dot( lightRec.direction, hit.normal ) < 0.0 ) {

							lightRec.pdf = 0.0;

						}

						// evaluate the bsdf toward the light. The pdf is 0 without NEE
						if ( lightRec.pdf > 0.0 ) {

							let evalRec = ${ bsdfEvalPdfFn }( hit, surface, view, lightRec.direction );
							lightEvalColor = evalRec.color;
							lightEvalPdf = evalRec.pdf;
							shadowHitPoint = hitPoint;
							shadowHitNormal = hit.normal;
							shadowStack = ${ getShadowMediumStackFn }(
								medium.stack, objectInfo.materialIndex, hit.side, ! materialMedium.volume,
								ray.direction, lightRec.direction, hit.normal,
							);

						}

						// sample the next bounce direction
						scatterRec = ${ bsdfSampleFn }( hit, surface, view );

						// the denoiser's albedo and normal, from the first scatter
						if ( ! auxFound ) {

							auxFound = ${ isAuxSurfaceFn }( surface, scatterRec );
							auxAlbedo = saturate( throughputColor * surface.color );
							auxNormal = surface.normal;

						}

						isTerminated = all( scatterRec.color == vec3f( 0.0 ) ) || ${ isTerminatingScatterFunc }( scatterRec );
						let isTransmissive = scatterRec.scatterType == ${ SCATTER_TRANSMISSION }u;
						isCameraPath = isCameraPath && isTransmissive;

						// the bounce also counts toward its kind's limit
						let maxTypeBounces = vec3u( ${ maxDiffuseBounces }, ${ maxGlossyBounces }, ${ maxTransmissiveBounces } );
						isTerminated = isTerminated || ${ countBounceFn }( &bounceCounts, scatterRec.scatterType, maxTypeBounces );

						// transmitting through a surface hidden from shadow rays keeps the previous vertex's pdf for MIS, like
						// an alpha pass through
						keepsScatterPdf = isShadowHidden && isTransmissive;

						// track the smallest pdf seen along the path for the glossy filter
						minPdf = min( minPdf, scatterRec.pdf );

						// refracting through a volume's surface enters or exits it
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

						}

						bounceOrigin = ${ offsetRayOriginFunc }( hitPoint, scatterRec.direction, hit.normal );

					}

					// finished paths skip the bounce but still gather the vertex's light below
					let newBounce = hit.bounce + 1u;
					isTerminated = isTerminated || newBounce >= ${ maxBounces };

					// Russian roulette from the second vertex on, as in Cycles' path_state_continuation_probability
					if ( ! isTerminated && hit.bounce >= 1u ) {

						let rrThroughput = throughputColor * scatterRec.color / scatterRec.pdf;
						let rrProb = saturate( sqrt( max( max( rrThroughput.r, rrThroughput.g ), rrThroughput.b ) ) );
						isTerminated = rrProb <= 0.0 || ${ rand1 }( ${ RNG_INDEX_RUSSIAN_ROULETTE } ) > rrProb;
						if ( ! isTerminated ) {

							// fold the survival boost into the scatter color
							scatterRec.color /= rrProb;

						}

					}

					// LogicKernel, resolving the vertex on its next pass
					// the vertex's light sample and emission, with the pre-scatter throughput, clamped at the segment's depth
					if ( lightRec.pdf > 0.0 ) {

						let directLight = ${ getLightContributionFn }( lightRec, lightEvalColor, lightEvalPdf, shadowHitPoint, shadowHitNormal, shadowStack, throughputColor, bounce );
						resultColor += vec4f( directLight, 0.0 );

					}

					resultColor += vec4f( ${ clampPathContributionFunc }( throughputColor * emission, bounce ), 0.0 );

					if ( isTerminated ) {

						break;

					}

					// apply the scatter across the next segment
					throughputColor *= scatterRec.color / scatterRec.pdf;
					scatterPdf = select( scatterRec.pdf, scatterPdf, keepsScatterPdf );
					misOrigin = select( bounceOrigin, misOrigin, keepsScatterPdf );
					mediumScattered = false;
					if ( all( throughputColor == vec3f( 0.0 ) ) ) {

						break;

					}

					// MaterialKernel
					// the next segment starts at the bounce origin
					ray.origin = bounceOrigin;
					ray.direction = scatterRec.direction;
					rayStart = 0.0;
					maxDist = 0.0;
					traceOrigin = ray.origin;

					${ rngNextBounce }();

				}

				// visible lights are opaque against a transparent background
				resultColor += vec4f( lightHitColor, 0.0 );
				if ( cameraHitLight ) {

					resultColor.a = 1.0;

				}

				// store the light the path found at each surface
				${ ifLightCache/* wgsl */`
					for ( var i = 0u; i < cacheRecordCount; i ++ ) {

						let record = cacheRecords[ i ];
						let light = PI * ( resultColor.rgb - record.colorBefore ) / record.weight;
						${ addCachedLightFn }( record.cell, light );

					}
				` }

				let nextSampleCount = sampleCount + 1;
				// store the color rows top down to match a rasterized render target
				let colorIndex = vec2u( indexUV.x, targetDimensions.y - 1u - indexUV.y );

				// the color is updated in place, a layer per channel. Firefox doesn't accept storage textures as function
				// arguments, so the binding is accessed directly
				let prevColor = vec4f(
					textureLoad( ${ params.outputTarget }, colorIndex, 0 ).r,
					textureLoad( ${ params.outputTarget }, colorIndex, 1 ).r,
					textureLoad( ${ params.outputTarget }, colorIndex, 2 ).r,
					textureLoad( ${ params.outputTarget }, colorIndex, 3 ).r,
				);
				let blendedColor = ${ weightedAlphaBlendFn }( prevColor, resultColor, 1.0 / f32( nextSampleCount ) );
				textureStore( ${ params.sampleCountTarget }, indexUV, vec4( ${ SAMPLE_DISPATCHED_FLAG }u | nextSampleCount ) );
				textureStore( ${ params.outputTarget }, colorIndex, 0, vec4f( blendedColor.r ) );
				textureStore( ${ params.outputTarget }, colorIndex, 1, vec4f( blendedColor.g ) );
				textureStore( ${ params.outputTarget }, colorIndex, 2, vec4f( blendedColor.b ) );
				textureStore( ${ params.outputTarget }, colorIndex, 3, vec4f( blendedColor.a ) );

				// the auxiliary images are blended the same way, in the same row order
				if ( accumulateAux != 0u ) {

					var auxPacked: vec3u;
					for ( var layer = 0u; layer < ${ AUX_LAYERS }u; layer ++ ) {

						auxPacked[ layer ] = textureLoad( ${ params.auxTarget }, colorIndex, layer ).r;

					}

					auxPacked = ${ blendAuxFn }( auxPacked, auxAlbedo, auxNormal, 1.0 / f32( nextSampleCount ) );
					for ( var layer = 0u; layer < ${ AUX_LAYERS }u; layer ++ ) {

						textureStore( ${ params.auxTarget }, colorIndex, layer, vec4u( auxPacked[ layer ] ) );

					}

				}

			}`;

		super( shader( params ) );

		this.defineUniformAccessors( params );

	}

}
