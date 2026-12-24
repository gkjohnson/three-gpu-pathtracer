/** @import { Object3D, Mesh } from 'three/webgpu' */
/** @import { WebGPUPathTracer } from '../WebGPUPathTracer.js' */
import { Box3, Camera, Matrix3, HalfFloatType, RedIntegerFormat, RGBAFormat, RGBAIntegerFormat, StorageBufferAttribute, StorageTexture, UnsignedIntType, Vector2, Vector3 } from 'three/webgpu';
import { globalId, storage, texture, textureStore, uniform } from 'three/tsl';
import { rayStruct, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { ComputeKernel } from '../compute/ComputeKernel.js';
import { createOutputTarget, createSampleCountTarget } from '../compute/targets.js';
import { SAMPLE_COUNT_MASK } from '../constants.js';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// Vertices are matched as three.js' "SeamStitchGenerator" matches the sides of a seam: by their world position, with a tolerance
// relative to the size of the scene, and with at least this cosine between their normals, so that sharper edges stay apart
const POSITION_TOLERANCE = 1e-6;
const NORMAL_THRESHOLD = 0.9;

// how many times over the light is averaged with the vertices around, which clears up the noise
const SMOOTH_PASSES = 3;

// the texels each triangle around a vertex takes
const ENTRY_LENGTH = 3;

const _bounds = /* @__PURE__ */ new Box3();
const _box = /* @__PURE__ */ new Box3();
const _position = /* @__PURE__ */ new Vector3();
const _normal = /* @__PURE__ */ new Vector3();
const _normalMatrix = /* @__PURE__ */ new Matrix3();
const _a = /* @__PURE__ */ new Vector3();
const _b = /* @__PURE__ */ new Vector3();
const _c = /* @__PURE__ */ new Vector3();
const _ab = /* @__PURE__ */ new Vector3();
const _ac = /* @__PURE__ */ new Vector3();
const _indices = [ 0, 0, 0 ];

// the width of the cache's texture, whose vertices are wrapped into rows
const CACHE_WIDTH = 2048;

// marks an object that isn't baked in the cache's vertex ids
export const NO_VERTICES = 0xffffffff;

function createCacheTexture( count = 1 ) {

	const result = new StorageTexture( CACHE_WIDTH, Math.max( Math.ceil( count / CACHE_WIDTH ), 1 ) );
	result.format = RGBAFormat;
	result.type = HalfFloatType;
	result.generateMipmaps = false;
	return result;

}

const createLightNode = () => storage( new StorageBufferAttribute( 1, 4 ), 'vec4f' );

// reads the vertices' accumulated light from the tracer's output, with whether they have any samples yet in the alpha
class VertexLoadKernel extends ComputeKernel {

	constructor() {

		const params = {
			outputTarget: textureStore( createOutputTarget() ).toReadOnly(),
			sampleCountTarget: textureStore( createSampleCountTarget() ).toReadOnly(),
			result: createLightNode(),
			count: uniform( 0, 'uint' ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				let pixel = globalId.x;
				if ( pixel >= ${ params.count } ) {

					return;

				}

				// pixel i renders vertex i, and the tracer stores the rows top down
				let dims = textureDimensions( ${ params.outputTarget } );
				let texel = vec2u( pixel % dims.x, dims.y - 1u - pixel / dims.x );
				let count = textureLoad( ${ params.sampleCountTarget }, vec2u( pixel % dims.x, pixel / dims.x ) ).r & ${ SAMPLE_COUNT_MASK }u;
				${ params.result }[ pixel ] = vec4f(
					textureLoad( ${ params.outputTarget }, texel, 0 ).r,
					textureLoad( ${ params.outputTarget }, texel, 1 ).r,
					textureLoad( ${ params.outputTarget }, texel, 2 ).r,
					select( 0.0, 1.0, count > 0u ),
				);

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

// Averages each vertex's light with that of the vertices it shares triangles with, of those that have any. Vertices at a hard edge share none, so the
// light doesn't cross it
class VertexSmoothKernel extends ComputeKernel {

	constructor( triangles ) {

		const params = {
			light: createLightNode().toReadOnly(),
			result: createLightNode(),
			vertexCount: uniform( 0, 'uint' ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				if ( globalId.x >= 2u * ${ params.vertexCount } ) {

					return;

				}

				// the backs come after the fronts
				let vertex = globalId.x % ${ params.vertexCount };
				let side = globalId.x - vertex;
				let own = ${ params.light }[ globalId.x ];
				let range = ${ linearTextureLoadUintFn }( ${ triangles }, vertex );
				var sum = vec4f( 0.0 );
				for ( var i = range.x; i < range.y; i += ${ ENTRY_LENGTH }u ) {

					sum += own;
					sum += ${ params.light }[ side + ${ linearTextureLoadUintFn }( ${ triangles }, i + 1u ).w ];
					sum += ${ params.light }[ side + ${ linearTextureLoadUintFn }( ${ triangles }, i + 2u ).w ];

				}

				${ params.result }[ globalId.x ] = select( own, sum / max( sum.a, 1.0 ), sum.a > 0.0 );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

// copies the welded vertices' light into a mesh's vertex attributes
class VertexCopyKernel extends ComputeKernel {

	constructor() {

		const params = {
			light: createLightNode().toReadOnly(),
			vertexIds: storage( new StorageBufferAttribute( new Uint32Array( 1 ), 1 ), 'uint' ).toReadOnly(),
			front: createLightNode(),
			back: createLightNode(),
			vertexCount: uniform( 0, 'uint' ),
			count: uniform( 0, 'uint' ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				if ( globalId.x >= ${ params.count } ) {

					return;

				}

				let vertex = ${ params.vertexIds }[ globalId.x ];
				${ params.front }[ globalId.x ] = ${ params.light }[ vertex ];
				${ params.back }[ globalId.x ] = ${ params.light }[ vertex + ${ params.vertexCount } ];

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

// writes the irradiance of the welded vertices, the fronts then the backs, for the bake to read as its cache
class VertexCacheKernel extends ComputeKernel {

	constructor() {

		const params = {
			light: createLightNode().toReadOnly(),
			result: textureStore( createCacheTexture() ).toWriteOnly(),
			vertexCount: uniform( 0, 'uint' ),
			globalId: globalId,
		};

		const fn = wgslTagFn/* wgsl */`
			fn compute( globalId: vec3u ) -> void {

				if ( globalId.x >= 2u * ${ params.vertexCount } ) {

					return;

				}

				textureStore( ${ params.result }, vec2u( globalId.x % ${ CACHE_WIDTH }u, globalId.x / ${ CACHE_WIDTH }u ), ${ params.light }[ globalId.x ] );

			}
		`;

		super( fn( params ) );

		this.defineUniformAccessors( params );

	}

}

/**
 * Camera for baking lightmaps into vertices with `VertexLightmapShadingModel`. Pixel i renders the i-th welded
 * vertex, and the pixels after those the vertices' backs, so the tracer must be sized with `getSize`. Each sample lands on a point of a triangle around the vertex,
 * weighted toward it the way the vertex's value is spread across its triangles when drawn, so the vertex gets the
 * light of its surroundings rather than of its corner alone. `copyToAttributes` writes the result into a mesh's
 * `StorageBufferAttribute`s.
 */
export class VertexLightmapCamera extends Camera {

	/**
	 * @param {Object3D} root - A mesh or hierarchy of meshes with normals, in the scene given to the tracer.
	 * @param {Object} [options]
	 * @param {number} [options.originOffset=1e-4] - Distance above the surface the ray starts.
	 * @param {function(Mesh):boolean} [options.filter] - Whether a mesh is baked.
	 * @param {function(Mesh):boolean} [options.isTwoSided] - Whether a mesh's back is baked too.
	 */
	constructor( root, options = {} ) {

		super();

		const { originOffset = 1e-4, filter = () => true, isTwoSided = () => false } = options;
		this.root = root;
		this.originOffset = uniform( originOffset );
		this.vertexCount = 0;
		this.filter = filter;
		this.isTwoSided = isTwoSided;

		// the welded vertex of each mesh vertex
		this._meshVertexIds = new Map();

		// The triangles around each welded vertex, in a texture since the kernels have no storage buffers to spare: a texel per vertex with
		// where its triangles start and end, then three per triangle with its corners in the world, the vertex's own first, along
		// with the cumulative area share, then the welded vertices of the other two
		this._triangles = texture( new LinearDataTexture( new Uint32Array( 4 ), 4, RGBAIntegerFormat, UnsignedIntType ) ).setName( 'vertexTriangles' );

		this._size = uniform( new Vector2() );
		this._vertexCountUniform = uniform( 0, 'uint' );
		this._loadKernel = new VertexLoadKernel();
		this._smoothKernel = new VertexSmoothKernel( this._triangles );
		this._copyKernel = new VertexCopyKernel();
		this._backPlaceholder = this._copyKernel.back;

		// the light of the welded vertices, their fronts then their backs, read and written in turns
		this._light = [ null, null ];
		// The cache the bake reads back at the surfaces its rays reach: the irradiance of the welded vertices, and where to find
		// them, which is where each object's vertices start, then the welded vertex of each
		this._bvhData = null;
		this._cacheKernel = new VertexCacheKernel();
		this.cache = texture( createCacheTexture() ).setName( 'vertexCache' );
		this.cacheIds = texture( new LinearDataTexture( new Uint32Array( 1 ), 1, RedIntegerFormat, UnsignedIntType ) ).setName( 'vertexCacheIds' );

		this.updateVertices();

	}

	/**
	 * The tracer size that gives every welded vertex a pixel.
	 *
	 * @param {Vector2} target
	 * @returns {Vector2}
	 */
	getSize( target ) {

		const pixels = 2 * this.vertexCount;
		const width = Math.max( Math.ceil( Math.sqrt( pixels ) ), 1 );
		return target.set( width, Math.max( Math.ceil( pixels / width ), 1 ) );

	}

	/**
	 * Welds the vertices of the meshes under "root" again, after their geometry changes. Size the tracer and set
	 * the scene again afterward.
	 */
	updateVertices() {

		this._meshVertexIds.forEach( attribute => attribute.dispose() );
		this._meshVertexIds.clear();

		const meshes = [];
		_bounds.makeEmpty();
		this.root.updateMatrixWorld();
		this.root.traverse( mesh => {

			// an attribute can't hold a value for every instance
			if ( ! mesh.isMesh || mesh.isInstancedMesh || mesh.isBatchedMesh || ! mesh.geometry.attributes.normal || ! this.filter( mesh ) ) {

				return;

			}

			if ( mesh.geometry.boundingBox === null ) {

				mesh.geometry.computeBoundingBox();

			}

			_bounds.union( _box.copy( mesh.geometry.boundingBox ).applyMatrix4( mesh.matrixWorld ) );
			meshes.push( mesh );

		} );

		// the welded vertices at each position, which differ by their normals
		const tolerance = Math.max( ..._bounds.getSize( _position ).toArray(), POSITION_TOLERANCE ) * POSITION_TOLERANCE;
		const welds = new Map();
		const normals = [];
		meshes.forEach( mesh => {

			const { position, normal } = mesh.geometry.attributes;
			_normalMatrix.getNormalMatrix( mesh.matrixWorld );

			const vertexIds = new Uint32Array( position.count );
			for ( let i = 0; i < position.count; i ++ ) {

				_position.fromBufferAttribute( position, i ).applyMatrix4( mesh.matrixWorld );
				_normal.fromBufferAttribute( normal, i ).applyNormalMatrix( _normalMatrix );

				const key = `${ Math.round( _position.x / tolerance ) },${ Math.round( _position.y / tolerance ) },${ Math.round( _position.z / tolerance ) }`;
				let ids = welds.get( key );
				if ( ids === undefined ) {

					ids = [];
					welds.set( key, ids );

				}

				let id = ids.find( id => _normal.dot( normals[ id ] ) >= NORMAL_THRESHOLD );
				if ( id === undefined ) {

					id = normals.length;
					ids.push( id );
					normals.push( _normal.clone() );

				}

				vertexIds[ i ] = id;

			}

			this._meshVertexIds.set( mesh, new StorageBufferAttribute( vertexIds, 1 ) );

		} );

		this.vertexCount = normals.length;
		this._vertexCountUniform.value = normals.length;
		this._updateTriangles();
		this._light.forEach( attribute => attribute?.dispose() );
		this._light = this._light.map( () => new StorageBufferAttribute( Math.max( 2 * normals.length, 1 ), 4 ) );

	}

	/**
	 * Calls back with every mesh that is baked.
	 *
	 * @param {function(Mesh):void} callback
	 */
	forEachMesh( callback ) {

		this._meshVertexIds.forEach( ( vertexIds, mesh ) => callback( mesh ) );

	}

	// makes the cache for the scene as the tracer packed it, from "BVHComputeData.getAllObjectInfo"
	_updateCache( infos ) {

		const starts = new Map();
		let length = infos.length;
		this._meshVertexIds.forEach( ( vertexIds, mesh ) => {

			starts.set( mesh, length );
			length += vertexIds.count;

		} );

		const ids = new Uint32Array( length ).fill( NO_VERTICES );
		infos.forEach( ( { object }, i ) => ids[ i ] = starts.get( object ) ?? NO_VERTICES );
		this._meshVertexIds.forEach( ( vertexIds, mesh ) => ids.set( vertexIds.array, starts.get( mesh ) ) );

		this.cacheIds.value.dispose();
		this.cacheIds.value = new LinearDataTexture( ids, 1, RedIntegerFormat, UnsignedIntType );
		this.cache.value.dispose();
		this.cache.value = createCacheTexture( 2 * this.vertexCount );

	}

	/**
	 * Reads the vertices' accumulated light and smooths it, for `copyToAttributes`. Call it after `renderSample` to see the bake
	 * progress.
	 *
	 * @param {WebGPUPathTracer} pathTracer
	 */
	updateLight( pathTracer ) {

		const { _loadKernel, _smoothKernel, _light, vertexCount } = this;
		const { _renderer } = pathTracer;
		_loadKernel.outputTarget = pathTracer._pathTracer.outputTarget;
		_loadKernel.sampleCountTarget = pathTracer._pathTracer.sampleCountTarget;
		_loadKernel.result = _light[ 0 ];
		_loadKernel.count = 2 * vertexCount;
		_renderer.compute( _loadKernel.kernel, _loadKernel.getDispatchSize( 2 * vertexCount ) );

		_smoothKernel.vertexCount = vertexCount;
		for ( let i = 0; i < SMOOTH_PASSES; i ++ ) {

			_smoothKernel.light = _light[ 0 ];
			_smoothKernel.result = _light[ 1 ];
			_renderer.compute( _smoothKernel.kernel, _smoothKernel.getDispatchSize( 2 * vertexCount ) );
			_light.reverse();

		}

		const { _cacheKernel, cache } = this;
		_cacheKernel.light = _light[ 0 ];
		_cacheKernel.result = cache.value;
		_cacheKernel.vertexCount = vertexCount;
		_renderer.compute( _cacheKernel.kernel, _cacheKernel.getDispatchSize( 2 * vertexCount ) );

	}

	/**
	 * Writes the vertices' light, the irradiance, into two vertex attributes for a mesh under "root", for its front and its back.
	 *
	 * @param {WebGPUPathTracer} pathTracer
	 * @param {Mesh} mesh
	 * @param {StorageBufferAttribute} front - Four components per vertex of the mesh's geometry.
	 * @param {StorageBufferAttribute|null} [back=null] - For a mesh that's lit on both sides.
	 */
	copyToAttributes( pathTracer, mesh, front, back = null ) {

		const { _copyKernel } = this;
		const vertexIds = this._meshVertexIds.get( mesh );
		_copyKernel.light = this._light[ 0 ];
		_copyKernel.vertexIds = vertexIds;
		_copyKernel.front = front;
		_copyKernel.back = back ?? this._backPlaceholder;
		_copyKernel.vertexCount = this.vertexCount;
		_copyKernel.count = vertexIds.count;
		pathTracer._renderer.compute( _copyKernel.kernel, _copyKernel.getDispatchSize( vertexIds.count ) );

	}

	getCameraRayFn() {

		// called by the tracer when the scene, camera or size changes
		const update = ( { _bvhData } ) => {

			this.getSize( this._size.value );
			if ( this._bvhData !== _bvhData ) {

				this._bvhData = _bvhData;
				this._updateCache( _bvhData.getAllObjectInfo() );

			}

			return false;

		};

		return { fn: this._getCameraRayNode(), update };

	}

	dispose() {

		this._loadKernel.dispose();
		this._smoothKernel.dispose();
		this._cacheKernel.dispose();
		this.cache.value.dispose();
		this.cacheIds.value.dispose();
		this._copyKernel.dispose();
		this._light.forEach( attribute => attribute.dispose() );
		this._meshVertexIds.forEach( attribute => attribute.dispose() );
		this._triangles.value.dispose();

	}

	// lands each ray on a point around the pixel's vertex, so the tracer shades it as the first hit with light sampling
	_getCameraRayNode() {

		const { _triangles, _size, _vertexCountUniform, originOffset } = this;
		return wgslTagFn/* wgsl */`
			fn getCameraRay( pixel: vec2u, sample: vec2f, resolution: vec2f, ray: ptr<function, ${ rayStruct }> ) -> bool {

				// a render smaller than the full size, such as the low res preview, samples every few vertices
				let dims = ${ _size };
				let scaled = vec2u( floor( ( vec2f( pixel ) + 0.5 ) * dims / resolution ) );
				let index = scaled.y * u32( dims.x ) + scaled.x;
				let isBack = index >= ${ _vertexCountUniform };
				let vertex = select( index, index - ${ _vertexCountUniform }, isBack );
				if ( vertex >= ${ _vertexCountUniform } ) {

					return false;

				}

				let start = ${ linearTextureLoadUintFn }( ${ _triangles }, vertex ).x;
				let end = ${ linearTextureLoadUintFn }( ${ _triangles }, vertex ).y;
				if ( start == end || ( isBack && ${ linearTextureLoadUintFn }( ${ _triangles }, vertex ).z == 0u ) ) {

					return false;

				}

				// a triangle around the vertex by area, reusing the sample within its share
				var entry = end - ${ ENTRY_LENGTH }u;
				var low = 0.0;
				for ( var i = start; i < end - ${ ENTRY_LENGTH }u; i += ${ ENTRY_LENGTH }u ) {

					let cdf = bitcast<f32>( ${ linearTextureLoadUintFn }( ${ _triangles }, i ).w );
					if ( sample.x < cdf ) {

						entry = i;
						break;

					}

					low = cdf;

				}

				let high = bitcast<f32>( ${ linearTextureLoadUintFn }( ${ _triangles }, entry ).w );
				let u = clamp( ( sample.x - low ) / ( high - low ), 0.0, 1.0 );

				// a point weighted by the vertex's barycentric coordinate: the coordinate follows Beta( 2, 2 ),
				// inverted in closed form, and the remainder is split uniformly between the other corners
				let weight = 0.5 - sin( asin( 1.0 - 2.0 * u ) / 3.0 );
				let p0 = bitcast<vec3f>( ${ linearTextureLoadUintFn }( ${ _triangles }, entry ).xyz );
				let p1 = bitcast<vec3f>( ${ linearTextureLoadUintFn }( ${ _triangles }, entry + 1u ).xyz );
				let p2 = bitcast<vec3f>( ${ linearTextureLoadUintFn }( ${ _triangles }, entry + 2u ).xyz );
				let position = p0 * weight + ( 1.0 - weight ) * ( p1 * sample.y + p2 * ( 1.0 - sample.y ) );
				let faceNormal = select( 1.0, - 1.0, isBack ) * normalize( cross( p1 - p0, p2 - p0 ) );

				ray.origin = position + faceNormal * ${ originOffset };
				ray.direction = - faceNormal;
				ray.maxDist = 2.0 * ${ originOffset };
				return true;

			}
		`;

	}

	// lists the triangles around each welded vertex
	_updateTriangles() {

		// calls back with each corner of every triangle: its welded vertex, the triangle's world area and the corners from it on
		const corners = [ _a, _b, _c ];
		const forEachCorner = callback => {

			this._meshVertexIds.forEach( ( vertexIds, mesh ) => {

				const { index, attributes: { position } } = mesh.geometry;
				const isTwoSided = this.isTwoSided( mesh );
				for ( let i = 0, l = index ? index.count : position.count; i < l; i += 3 ) {

					for ( let j = 0; j < 3; j ++ ) {

						_indices[ j ] = index ? index.getX( i + j ) : i + j;
						corners[ j ].fromBufferAttribute( position, _indices[ j ] ).applyMatrix4( mesh.matrixWorld );

					}

					const area = _ab.subVectors( _b, _a ).cross( _ac.subVectors( _c, _a ) ).length() / 2;
					for ( let j = 0; j < 3 && area > 0; j ++ ) {

						const next = ( j + 1 ) % 3;
						const last = ( j + 2 ) % 3;
						const [ id0, id1, id2 ] = [ j, next, last ].map( corner => vertexIds.array[ _indices[ corner ] ] );
						callback( id0, area, isTwoSided, corners[ j ], corners[ next ], corners[ last ], id1, id2 );

					}

				}

			} );

		};

		// each vertex's triangles, contiguous, with the cumulative area share for picking one
		const { vertexCount } = this;
		const counts = new Uint32Array( vertexCount );
		const totalAreas = new Float32Array( vertexCount );
		let entryCount = 0;
		forEachCorner( ( vertex, area ) => {

			counts[ vertex ] ++;
			totalAreas[ vertex ] += area;
			entryCount ++;

		} );

		const data = new Uint32Array( 4 * Math.max( vertexCount + entryCount * ENTRY_LENGTH, 1 ) );
		const floats = new Float32Array( data.buffer );
		let start = vertexCount;
		for ( let i = 0; i < vertexCount; i ++ ) {

			// the end moves along as the triangles are written below
			data[ 4 * i ] = start;
			data[ 4 * i + 1 ] = start;
			start += counts[ i ] * ENTRY_LENGTH;

		}

		const cumulativeAreas = new Float32Array( vertexCount );
		forEachCorner( ( vertex, area, isTwoSided, p0, p1, p2, id1, id2 ) => {

			const entry = 4 * data[ 4 * vertex + 1 ];
			cumulativeAreas[ vertex ] += area;
			p0.toArray( floats, entry );
			p1.toArray( floats, entry + 4 );
			p2.toArray( floats, entry + 8 );
			floats[ entry + 3 ] = cumulativeAreas[ vertex ] / totalAreas[ vertex ];
			data[ entry + 7 ] = id1;
			data[ entry + 11 ] = id2;
			data[ 4 * vertex + 1 ] += ENTRY_LENGTH;
			data[ 4 * vertex + 2 ] = isTwoSided ? 1 : 0;

		} );

		this._triangles.value.dispose();
		this._triangles.value = new LinearDataTexture( data, 4, RGBAIntegerFormat, UnsignedIntType );

	}

}
