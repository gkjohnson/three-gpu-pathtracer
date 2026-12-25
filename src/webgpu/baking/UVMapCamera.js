/** @import { Object3D } from 'three/webgpu' */
/** @import { WebGPUPathTracer } from '../WebGPUPathTracer.js' */
import { Camera, StructTypeNode } from 'three/webgpu';
import { texture } from 'three/tsl';
import { wgslTagFn, contextProxy, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { UVTriangleIdTexture } from './UVTriangleIdTexture.js';

// random points tried within a texel before falling back to its center, as Cycles' bake does
const JITTER_ATTEMPTS = 10;

// the surface at a texel: its triangle and barycentric coordinates in the tracer's buffers, the index of
// the object's record, and the world position and face normal
export const texelSurfaceStruct = new StructTypeNode( {
	indices: 'vec3u',
	barycoord: 'vec3f',
	objectIndex: 'uint',
	position: 'vec3f',
	faceNormal: 'vec3f',
}, 'TexelSurface' );

// barycentric coordinates of p in the 2d triangle abc
const uvBarycentric = wgslTagFn/* wgsl */`
	fn uvBarycentric( p: vec2f, a: vec2f, b: vec2f, c: vec2f ) -> vec3f {

		let v0 = b - a;
		let v1 = c - a;
		let v2 = p - a;
		let denom = v0.x * v1.y - v1.x * v0.y;
		let v = ( v2.x * v1.y - v1.x * v2.y ) / denom;
		let w = ( v0.x * v2.y - v2.x * v0.y ) / denom;
		return vec3f( 1.0 - v - w, v, w );

	}
`;

// a new pseudo random point in [ 0, 1 ) from the last one
const rehash2 = wgslTagFn/* wgsl */`
	fn rehash2( p: vec2f ) -> vec2f {

		var h = bitcast<vec2u>( p ) * 747796405u + 2891336453u;
		h = ( ( h >> ( ( h >> vec2u( 28u ) ) + 4u ) ) ^ h ) * 277803737u;
		h = ( h >> vec2u( 22u ) ) ^ h;
		return vec2f( h >> vec2u( 8u ) ) / 16777216.0;

	}
`;

/**
 * Base camera that starts each path at a texel of the meshes' shared "uv1" atlas instead of a pixel, so
 * the path tracer renders a map in uv space. Subclasses decide the ray from the texel's surface, such as
 * `AOMapCamera` and `LightmapCamera`.
 */
export class UVMapCamera extends Camera {

	/**
	 * @param {Object3D} root - A mesh or hierarchy whose indexed meshes share one "uv1" atlas, such as from
	 *   three.js' `unwrapUVs`, in the scene given to the tracer.
	 */
	constructor( root ) {

		super();

		this.root = root;
		this.idTexture = new UVTriangleIdTexture();
		this._idTextureNode = texture( this.idTexture.texture ).setSampler( false );

	}

	getCameraRayFn() {

		// called by the tracer when the scene or size changes
		const update = pathTracer => {

			this._updateTriangleIds( pathTracer );
			return false;

		};

		return { fn: this._getCameraRayNode(), update };

	}

	dispose() {

		this.idTexture.dispose();

	}

	// returns the "getCameraRay" function, built on "_getTexelSurfaceNode"
	_getCameraRayNode() {

		throw new Error( 'UVMapCamera: "_getCameraRayNode" must be implemented.' );

	}

	// returns a "getTexelSurface( pixel, sample, resolution, surface ) -> bool" function finding the surface at the
	// point "sample" within the texel of the pixel, false if no triangle covers it
	_getTexelSurfaceNode() {

		const { _idTextureNode } = this;
		const objects = contextProxy( 'bvhData.storage.objects' );
		const getTriangleIndices = contextProxyFn( 'bvhData.fns.getTriangleIndices' );
		const getVertex = contextProxyFn( 'bvhData.fns.getVertex' );

		return wgslTagFn/* wgsl */`
			fn getTexelSurface( pixel: vec2u, sample: vec2f, resolution: vec2f, surface: ptr<function, ${ texelSurfaceStruct }> ) -> bool {

				// a render smaller than the atlas, such as the low res preview, samples every few texels across all of
				// it. The tracer stores pixel rows flipped
				let dims = vec2f( textureDimensions( ${ _idTextureNode }, 0 ) );
				let scaled = floor( ( vec2f( pixel ) + 0.5 ) * dims / resolution );
				let texel = vec2f( scaled.x, dims.y - 1.0 - scaled.y );
				let ids = textureLoad( ${ _idTextureNode }, vec2i( texel ), 0 );
				let id = i32( round( ids.r ) ) - 1;
				if ( id < 0 ) {

					return false;

				}

				let objectIndex = u32( round( ids.g ) );
				let objectInfo = ${ objects }[ objectIndex ];
				let indices = ${ getTriangleIndices }( u32( id ), objectInfo.indexOffset );
				let v0 = ${ getVertex }( indices.x, objectInfo.attributesOffset );
				let v1 = ${ getVertex }( indices.y, objectInfo.attributesOffset );
				let v2 = ${ getVertex }( indices.z, objectInfo.attributesOffset );

				// the sample can fall outside the triangle, so other random points in the texel are tried
				// before falling back to its center, as Cycles' bake does
				// TODO: look at options for sampling every triangle touching the texel instead of one, like
				// three.js' LightMapper. Rasterizing the ids with a new sub-texel jitter every frame would be a
				// fine compromise, even though a texel's samples then don't follow one sequence
				var bary = ${ uvBarycentric }( ( texel + 0.5 ) / dims, v0.uv1, v1.uv1, v2.uv1 );
				var offset = vec2f( sample.x, 1.0 - sample.y );
				for ( var i = 0; i < ${ JITTER_ATTEMPTS }; i ++ ) {

					let jittered = ${ uvBarycentric }( ( texel + offset ) / dims, v0.uv1, v1.uv1, v2.uv1 );
					if ( min( jittered.x, min( jittered.y, jittered.z ) ) >= 0.0 ) {

						bary = jittered;
						break;

					}

					offset = ${ rehash2 }( offset );

				}

				let p0 = ( objectInfo.matrixWorld * vec4f( v0.position, 1.0 ) ).xyz;
				let p1 = ( objectInfo.matrixWorld * vec4f( v1.position, 1.0 ) ).xyz;
				let p2 = ( objectInfo.matrixWorld * vec4f( v2.position, 1.0 ) ).xyz;

				// the triangle normal from its winding, since the vertex normals can bend past it on thin edges. It's
				// transformed as a normal because a mirrored object's world positions wind the other way
				let localNormal = cross( v1.position - v0.position, v2.position - v0.position );
				let worldNormal = ( transpose( objectInfo.inverseMatrixWorld ) * vec4f( localNormal, 0.0 ) ).xyz;

				// a triangle with no area in the scene but some in the uv layout has no normal, so its texels are
				// declined like the empty ones rather than accumulating the non-finite values of normalizing zero
				if ( dot( worldNormal, worldNormal ) == 0.0 ) {

					return false;

				}

				surface.indices = indices;
				surface.barycoord = bary;
				surface.objectIndex = objectIndex;
				surface.position = p0 * bary.x + p1 * bary.y + p2 * bary.z;
				surface.faceNormal = normalize( worldNormal );
				return true;

			}
		`;

	}

	// renders the triangle ids of the meshes at the tracer's size
	_updateTriangleIds( pathTracer ) {

		const { x, y } = pathTracer._size;
		if ( x === 0 || y === 0 ) {

			return;

		}

		this.idTexture.setSize( x, y );

		// where the tracer packed the triangles of each geometry group
		const objects = [];
		this.root.traverse( mesh => {

			if ( ! mesh.isMesh ) {

				return;

			}

			const groupCount = Math.max( mesh.geometry.groups.length, 1 );
			for ( let i = 0; i < groupCount; i ++ ) {

				objects.push( pathTracer.getObjectInfo( mesh, 0, i ) );

			}

		} );

		this.idTexture.update( pathTracer._renderer, pathTracer._bvhData, objects );

	}

}
