import { StorageBufferAttribute } from 'three/webgpu';
import { ComputeKernel } from '../ComputeKernel.js';
import { uniform, storage, storageStruct, globalId } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';
import { rngInit, rand1, rand2, RNG_INDEX_ALPHA_TEST, RNG_INDEX_RUSSIAN_ROULETTE, RNG_INDEX_MEDIUM_DIRECTION, RNG_INDEX_MEDIUM_DISTANCE } from '../../nodes/random.wgsl.js';
import { rayDataStruct, traceQueuedRayStruct, rayQueueStruct } from './structs.js';
import {
	mediumStruct, mediumStackStruct, addToMediumStackFn, removeFromMediumStackFn, getCombinedMediumFn, getSubsurfaceMediumFn,
	isSubsurfaceMaterialFn, getShadowMediumStackFn, getShadowMediumDepthFn, sampleFogDistanceFn,
} from '../../nodes/medium.wgsl.js';
import { sampleHenyeyGreensteinFn, henyeyGreensteinPdfFn } from '../../nodes/sampling.wgsl.js';
import { dispersionColorWeightFunc } from '../../nodes/material.wgsl.js';
import { scatterRecordStruct, SCATTER_TRANSMISSION } from '../../nodes/structs.wgsl.js';
import { countBounceFn, addBounceFn, getBounceCountFn, BOUNCE_TRANSPARENT } from '../../nodes/bounceCounts.wgsl.js';
import { isTerminatingScatterFunc, offsetRayOriginFunc } from '../../nodes/utils.wgsl.js';
import { getShadowRayFn, getUnshadowedLightFn } from '../../nodes/lights.wgsl.js';
import {
	FLAG_FULLY_TRANSMISSIVE,
	FLAG_WALK_PENDING,
	FLAG_MEDIUM_SCATTERED,
	FLAG_FOG_SCATTER,
	FLAG_CAMERA_HIT_LIGHT,
	FLAG_LIGHT_MIS_WEIGHTED,
	hasFlagFn,
	setFlagFn,
	getFogBouncesFn,
	getSubsurfaceBouncesFn,
	packMediumBounceCountsFn,
	getRandomDepthFn,
} from './pathState.wgsl.js';
import { ifFeature } from '../../nodes/features.js';

// Pure material evaluation: live slots evaluate the vertex staged by LogicKernel, a surface or a scatter event in
// fog, sample the next direction, and enqueue the next bounce ray plus the NEE shadow ray toward the light
// LogicKernel selected.
export class MaterialKernel extends ComputeKernel {

	constructor( ) {

		const params = {
			globalSeed: uniform( 0, 'uint' ),
			rayCount: uniform( 0, 'uint' ),
			filterGlossy: uniform( 1 ),
			maxTransparentBounces: uniform( 5, 'uint' ),
			maxDiffuseBounces: uniform( 4, 'uint' ),
			maxGlossyBounces: uniform( 4, 'uint' ),
			maxTransmissiveBounces: uniform( 12, 'uint' ),
			maxBounces: uniform( 5, 'uint' ),
			maxFogBounces: uniform( 0, 'uint' ),

			rayDataStorage: storage( new StorageBufferAttribute( 1, 1 ), rayDataStruct ),
			rayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
			shadowRayQueue: storageStruct( new StorageBufferAttribute( 1, 1 ), rayQueueStruct ),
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
		const objectsStorage = contextProxy( 'bvhData.storage.objects' );

		// Queues the NEE shadow ray toward the light LogicKernel selected, from the hit point and its normal ( zero in
		// fog ), starting in the given media, and returns its index in the queue. A whole struct is written to the
		// buffer, which Safari needs
		const queueShadowRayFn = wgslTagFn/* wgsl */`
			fn queueShadowRay( input: ${ rayDataStruct }, hitPoint: vec3f, hitNormal: vec3f, stack: ${ mediumStackStruct } ) -> i32 {

				var shadowRay: ${ rayStruct };
				${ getShadowRayFn }( hitPoint, hitNormal, input.lightDirection, input.lightDist, &shadowRay );

				var queuedRay: ${ traceQueuedRayStruct };
				queuedRay.origin = shadowRay.origin;
				queuedRay.direction = shadowRay.direction;
				queuedRay.maxDist = shadowRay.maxDist;
				queuedRay.pixelIndex = input.pixelIndex;
				queuedRay.rngIndex = ${ getRandomDepthFn }( input.hit.bounce, input.bounceCounts, input.mediumBounceCounts );
				queuedRay.sampleIndex = input.sampleIndex;
				queuedRay.mediumDepth = ${ getShadowMediumDepthFn }( stack, queuedRay.maxDist );

				let shadowIndex = atomicAdd( &${ params.shadowRayQueue }.length, 1u );
				${ params.shadowRayQueue }.rays[ shadowIndex ] = queuedRay;
				return i32( shadowIndex );

			}
		`;

		// Queues the path's next segment to be traced, in fog up to a scatter distance sampled with the segment's own
		// random sequence index, which LogicKernel resolves. A whole struct is written to the buffer, which Safari needs
		const queueRayFn = wgslTagFn/* wgsl */`
			fn queueRay(
				index: u32, input: ${ rayDataStruct }, origin: vec3f, direction: vec3f, rngIndex: u32, maxDist: f32,
				medium: ${ mediumStruct }, throughput: vec3f,
			) -> void {

				let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
				${ rngInit }( ${ params.globalSeed }, indexUV, input.sampleIndex, rngIndex );
				var scatterDist = 0.0;
				${ ifFeature( 'FOG' )/* wgsl */`
					scatterDist = ${ sampleFogDistanceFn }( medium, throughput, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DISTANCE } ) );
				` }

				var queuedRay: ${ traceQueuedRayStruct };
				queuedRay.origin = origin;
				queuedRay.direction = direction;
				queuedRay.pixelIndex = input.pixelIndex;
				queuedRay.rngIndex = rngIndex;
				queuedRay.sampleIndex = input.sampleIndex;
				queuedRay.maxDist = select( maxDist, select( scatterDist, min( maxDist, scatterDist ), maxDist > 0.0 ), scatterDist > 0.0 );

				let rayIndex = atomicAdd( &${ params.rayQueue }.length, 1u );
				${ params.rayQueue }.rays[ rayIndex ] = queuedRay;
				${ params.rayDataStorage }[ index ].rayIntersectionIndex = i32( rayIndex );
				${ params.rayDataStorage }[ index ].scatterDist = scatterDist;

			}
		`;

		const fn = wgslTagFn/* wgsl */`

			fn compute(
				globalSeed: u32,
				rayCount: u32,
				filterGlossy: f32,
				maxTransparentBounces: u32,
				maxDiffuseBounces: u32,
				maxGlossyBounces: u32,
				maxTransmissiveBounces: u32,
				maxBounces: u32,
				maxFogBounces: u32,

				globalId: vec3u
			) -> void {

				let rayDataStorage = &${ params.rayDataStorage };

				// bound by "rayCount" rather than the pool length. The dispatch rounds up to the
				// workgroup size and those extra slots hold a zeroed pixel index
				var index = globalId.x;
				if ( index >= rayCount ) {

					return;

				}

				${ ifFeature( 'MATERIAL_GRAPHS' )/* wgsl */`
					// read the slots in their sorted order
					index = ${ params.materialSortIndices }[ index ];
				` }

				// whole structs are read from the buffer, not the pointer alias, which Safari fails to compile
				let input = ${ params.rayDataStorage }[ index ];
				if ( input.hit.objectIndex >= 0 && ! ${ hasFlagFn }( input.flags, ${ FLAG_WALK_PENDING }u ) ) {

					// evaluate the vertex staged by LogicKernel. Paths still walking a medium have none, and
					// CameraRayKernel starts new paths in the free slots
					let indexUV = vec2u( input.pixelIndex >> 16, input.pixelIndex & 0xFFFF );
					${ rngInit }( globalSeed, indexUV, input.sampleIndex, ${ getRandomDepthFn }( input.hit.bounce, input.bounceCounts, input.mediumBounceCounts ) );

					// the medium the path is in, which the bsdf sample may enter or exit
					var medium = input.medium;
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
					var shadowStack = medium.stack;
					var emission = vec3f( 0.0 );
					var minPdf = input.minPdf;
					var isFullyTransmissive = false;
					var keepsScatterPdf = false;
					var fogBounces = ${ getFogBouncesFn }( input.mediumBounceCounts );
					var bounceCounts = input.bounceCounts;
					var isTerminated = false;

					// without fog the surface branch below is a plain block
					${ ifFeature( 'FOG' )/* wgsl */`
						if ( ${ hasFlagFn }( input.flags, ${ FLAG_FOG_SCATTER }u ) ) {

							// A scatter event in fog, staged at "origin" by LogicKernel. The phase function is its own pdf, so a
							// sample's weight is one. Out of fog bounces the path ends here, keeping the light sampled at it
							lightEvalPdf = ${ henyeyGreensteinPdfFn }( dot( input.direction, input.lightDirection ), medium.anisotropy );
							lightEvalColor = vec3f( lightEvalPdf );
							scatterRec.direction = ${ sampleHenyeyGreensteinFn }( input.direction, medium.anisotropy, ${ rand2 }( ${ RNG_INDEX_MEDIUM_DIRECTION } ) );
							scatterRec.pdf = ${ henyeyGreensteinPdfFn }( dot( input.direction, scatterRec.direction ), medium.anisotropy );
							scatterRec.color = vec3f( scatterRec.pdf );
							isTerminated = fogBounces >= maxFogBounces;
							fogBounces ++;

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
						let blurRoughness = sqrt( clamp( 1.0 - filterGlossy * input.minPdf, 0.0, 1.0 ) ) * 0.5;

						var surface = ${ getSurfaceRecordFn }( objectInfo.materialIndex, objectInfo.color, vertexData, input.hit, view, blurRoughness );
						let materialMedium = ${ getMaterialMediumFn }( objectInfo.materialIndex );

						// a matte surface hit by the camera ray renders as a fully transparent, behind the lights its
						// segment passed, which stay opaque: at this point the result holds only those light hits
						let isMatte = ${ isMatteFn }( surface ) && input.hit.bounce == 0u;
						if ( isMatte ) {

							let cameraHitLight = ${ hasFlagFn }( input.flags, ${ FLAG_CAMERA_HIT_LIGHT }u );
							rayDataStorage[ index ].resultColor = vec4f( input.resultColor.rgb, select( 0.0, 1.0, cameraHitLight ) );
							rayDataStorage[ index ].throughputColor = vec3f( 0.0 );
							rayDataStorage[ index ].emission = vec3f( 0.0 );
							rayDataStorage[ index ].lightWeight = 0.0;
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
							let transparentBounces = ${ getBounceCountFn }( input.bounceCounts, ${ BOUNCE_TRANSPARENT }u );
							if ( transparentBounces >= maxTransparentBounces ) {

								rayDataStorage[ index ].throughputColor = vec3f( 0.0 );
								rayDataStorage[ index ].emission = vec3f( 0.0 );
								rayDataStorage[ index ].lightWeight = 0.0;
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

							// the pass through counts as a transparent bounce
							let alphaBounceCounts = ${ addBounceFn }( input.bounceCounts, ${ BOUNCE_TRANSPARENT }u );
							let alphaOrigin = ${ offsetRayOriginFunc }( vertexData.position.xyz, input.direction, input.hit.normal );
							if ( medium.subsurface != 0u ) {

								// inside a medium, SubsurfaceKernel walks on past the surface, from the surface. No fog
								// distance is sampled for a walked segment
								rayDataStorage[ index ].flags = ${ setFlagFn }( input.flags, ${ FLAG_WALK_PENDING }u, true );
								rayDataStorage[ index ].origin = alphaOrigin;
								rayDataStorage[ index ].rayStart = 0.0;
								rayDataStorage[ index ].scatterDist = 0.0;

							} else {

								// the origin advanced to the hit point, so the remaining budget shrinks by the distance already
								// traced. The ray keeps its origin, and only the queued traversal starts past the surface
								let maxDist = max( input.maxDist - input.hit.dist, 0.0 );
								${ queueRayFn }(
									index, input, alphaOrigin, input.direction,
									${ getRandomDepthFn }( input.hit.bounce, alphaBounceCounts, input.mediumBounceCounts ),
									maxDist, medium, throughputColor,
								);
								rayDataStorage[ index ].rayStart = input.rayStart + input.hit.dist;
								rayDataStorage[ index ].maxDist = maxDist;

							}

							// the surface is skipped, so no scatter or emission is staged for LogicKernel.
							// "pdf" is left alone so the previous scatter still weights the forward MIS,
							// and "bsdf" matches it so applying the scatter leaves the throughput as is.
							rayDataStorage[ index ].bounceCounts = alphaBounceCounts;
							rayDataStorage[ index ].emission = vec3f( 0.0 );
							rayDataStorage[ index ].scatterColor = vec3f( input.scatterPdf );
							rayDataStorage[ index ].lightWeight = 0.0;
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

						// the previous vertex's light sample already passed a surface hidden from shadow rays, so this one
						// skips lights behind it. Camera rays have no previous light sample
						let isMISWeighted = input.hit.bounce > 0u && ! ${ hasFlagFn }( input.flags, ${ FLAG_MEDIUM_SCATTERED }u );
						let isShadowHidden = isMISWeighted && objectInfo.visibleToShadowRays == 0u;
						let skipsLight = isShadowHidden && dot( input.lightDirection, input.hit.normal ) < 0.0;

						// evaluate the bsdf toward the light LogicKernel selected, whose pdf is in "lightWeight". It's 0 if NEE is
						// disabled
						if ( input.lightWeight > 0.0 && ! skipsLight ) {

							let evalRec = ${ bsdfEvalPdfFn }( input.hit, surface, view, input.lightDirection );
							lightEvalColor = evalRec.color;
							lightEvalPdf = evalRec.pdf;
							shadowHitPoint = vertexData.position.xyz;
							shadowHitNormal = input.hit.normal;
							shadowStack = ${ getShadowMediumStackFn }(
								medium.stack, objectInfo.materialIndex, input.hit.side, ! materialMedium.volume,
								input.direction, input.lightDirection, input.hit.normal,
							);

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
						isFullyTransmissive = ${ hasFlagFn }( input.flags, ${ FLAG_FULLY_TRANSMISSIVE }u ) && isTransmissive;

						// the bounce also counts toward its kind's limit
						let maxTypeBounces = vec3u( maxDiffuseBounces, maxGlossyBounces, maxTransmissiveBounces );
						isTerminated = isTerminated || ${ countBounceFn }( &bounceCounts, scatterRec.scatterType, maxTypeBounces );

						// transmitting through a surface hidden from shadow rays keeps the previous vertex's pdf for MIS, like
						// an alpha pass through
						keepsScatterPdf = isShadowHidden && isTransmissive;

						// track the smallest pdf seen along the path for the glossy filter
						minPdf = min( input.minPdf, scatterRec.pdf );

						// refracting through a volume's surface enters or exits it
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

						bounceOrigin = ${ offsetRayOriginFunc }( vertexData.position.xyz, scatterRec.direction, input.hit.normal );

					}

					// decide termination now so finished paths skip the bounce trace entirely - a
					// zeroed pdf reads as a terminating scatter in LogicKernel, which still resolves
					// the vertex's emission and NEE before freeing the slot
					let newBounce = input.hit.bounce + 1u;
					isTerminated = isTerminated || newBounce >= maxBounces;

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
					rayDataStorage[ index ].minPdf = minPdf;
					rayDataStorage[ index ].emission = emission;
					rayDataStorage[ index ].hit.bounce = newBounce;
					rayDataStorage[ index ].bounceCounts = bounceCounts;
					rayDataStorage[ index ].mediumBounceCounts = ${ packMediumBounceCountsFn }( fogBounces, ${ getSubsurfaceBouncesFn }( input.mediumBounceCounts ) );

					// the staged vertex is resolved. Inside a medium, SubsurfaceKernel walks the next segment
					let walksNext = ! isTerminated && medium.subsurface != 0u;
					var flags = input.flags;
					flags = ${ setFlagFn }( flags, ${ FLAG_FULLY_TRANSMISSIVE }u, isFullyTransmissive );
					flags = ${ setFlagFn }( flags, ${ FLAG_MEDIUM_SCATTERED }u, false );
					flags = ${ setFlagFn }( flags, ${ FLAG_FOG_SCATTER }u, false );
					flags = ${ setFlagFn }( flags, ${ FLAG_WALK_PENDING }u, walksNext );
					rayDataStorage[ index ].flags = flags;

					// the NEE shadow ray below still resolves the vertex's direct light, so only
					// the bounce segment is skipped for finished paths
					if ( ! isTerminated ) {

						rayDataStorage[ index ].origin = bounceOrigin;
						rayDataStorage[ index ].direction = scatterRec.direction;
						rayDataStorage[ index ].rayStart = 0.0;
						rayDataStorage[ index ].maxDist = 0.0;
						if ( walksNext ) {

							// no fog distance is sampled for a walked segment
							rayDataStorage[ index ].scatterDist = 0.0;

						} else {

							${ queueRayFn }(
								index, input, bounceOrigin, scatterRec.direction,
								${ getRandomDepthFn }( newBounce, input.bounceCounts, input.mediumBounceCounts ),
								0.0, medium, throughputColor * scatterRec.color / scatterRec.pdf,
							);

						}

					}

					// enqueue the shadow ray toward the light LogicKernel selected, and stage its unshadowed light for
					// LogicKernel in place of the light's emission and pdf
					if ( input.lightWeight > 0.0 && lightEvalPdf > 0.0 ) {

						let isMISWeightLight = ${ hasFlagFn }( input.flags, ${ FLAG_LIGHT_MIS_WEIGHTED }u );
						let light = ${ getUnshadowedLightFn }(
							input.lightWeight, input.lightColor, isMISWeightLight, lightEvalColor, lightEvalPdf,
							throughputColor, newBounce, maxBounces,
						);
						rayDataStorage[ index ].lightColor = light.rgb;
						rayDataStorage[ index ].lightWeight = light.a;
						rayDataStorage[ index ].shadowRayIntersectionIndex = ${ queueShadowRayFn }( input, shadowHitPoint, shadowHitNormal, shadowStack );

					} else {

						rayDataStorage[ index ].lightWeight = 0.0;
						rayDataStorage[ index ].shadowRayIntersectionIndex = - 1;

					}

				}

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}
