import { contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { hitRecordStruct } from './structs.wgsl.js';
import { offsetRayOriginFunc } from './utils.wgsl.js';

const getVertex = /* @__PURE__ */ contextProxyFn( 'bvhData.fns.getVertex' );

// the smallest cosines the bump shadowing divides by
const BUMP_SHADOWING_EPSILON = 1e-6;

// Fades out light on normal mapped surfaces as it nears the edge of the smooth surface, where it would otherwise be cut off.
// Cycles' "bump_shadowing_term", from "A Microfacet-Based Shadowing Function to Solve the Bump Terminator Problem"
export const bumpShadowingFunc = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn bumpShadowing( vertexNormal: vec3f, normal: vec3f, direction: vec3f ) -> f32 {

		let cosDirection = max( abs( dot( vertexNormal, direction ) ), ${ BUMP_SHADOWING_EPSILON } );
		let cosNormal = max( abs( dot( vertexNormal, normal ) ), ${ BUMP_SHADOWING_EPSILON } );
		let tan2Direction = max( 1.0 / ( cosDirection * cosDirection ) - 1.0, 0.0 );
		let tan2Normal = max( 1.0 / ( cosNormal * cosNormal ) - 1.0, 0.0 );

		// GGX shadowing, with a roughness from how far the normal map tilts the normal
		let alpha2 = saturate( 0.125 * tan2Normal );
		let lambda = 0.5 * ( sqrt( 1.0 + alpha2 * tan2Direction ) - 1.0 );
		return 1.0 / ( 1.0 + lambda );

	}

`;

// Returns the world space offset from a hit triangle to the smooth surface its vertex normals describe. Rays that start on
// the flat triangle instead are blocked by the triangles next to it, which gives shadows jagged edges
export const getSmoothOffsetFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn getSmoothOffset( hit: ${ hitRecordStruct }, attributesOffset: u32, matrixWorld: mat4x4f, vertexNormal: vec3f ) -> vec3f {

		let a = ${ getVertex }( hit.indices.x, attributesOffset );
		let b = ${ getVertex }( hit.indices.y, attributesOffset );
		let c = ${ getVertex }( hit.indices.z, attributesOffset );
		let normalA = normalize( a.normal.xyz );
		let normalB = normalize( b.normal.xyz );
		let normalC = normalize( c.normal.xyz );
		let point = hit.barycoord.x * a.position.xyz + hit.barycoord.y * b.position.xyz + hit.barycoord.z * c.position.xyz;
		let normal = hit.barycoord.x * normalA + hit.barycoord.y * normalB + hit.barycoord.z * normalC;

		// blend the point's distance below the tangent plane at each vertex
		let distances = vec3f(
			dot( normalA, a.position.xyz - point ),
			dot( normalB, b.position.xyz - point ),
			dot( normalC, c.position.xyz - point ),
		);
		let tangentDistance = dot( hit.barycoord, distances );

		// solve for the curve, exact for spheres and cylinders
		let normalLength = length( normal );
		let height = tangentDistance / ( 1.0 + normalLength );
		let offset = ( matrixWorld * vec4f( height * normal / normalLength, 0.0 ) ).xyz;

		// stay on the triangle if the curve is below it
		return select( vec3f( 0.0 ), offset, dot( offset, vertexNormal ) > 0.0 );

	}

`;

// Returns where a ray leaving a surface starts: on the smooth surface above it, or on the triangle below it
export const getSurfaceRayOriginFn = /* @__PURE__ */ wgslTagFn/* wgsl */`

	fn getSurfaceRayOrigin( point: vec3f, direction: vec3f, smoothOffset: vec3f, vertexNormal: vec3f, faceNormal: vec3f ) -> vec3f {

		if ( dot( direction, vertexNormal ) > 0.0 ) {

			return ${ offsetRayOriginFunc }( point + smoothOffset, vertexNormal, vertexNormal );

		}

		return ${ offsetRayOriginFunc }( point, - faceNormal, faceNormal );

	}

`;
