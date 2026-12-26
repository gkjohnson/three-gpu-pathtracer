/** @import { WebGPUPathTracer } from '../WebGPUPathTracer.js' */
import { Box3, Camera, Matrix3, RGIntegerFormat, StorageBufferAttribute, Triangle, UnsignedIntType, Vector3 } from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { VertexLightKernel } from '../compute/VertexLightKernel.js';
import { cameraSurfaceStruct } from '../nodes/structs.wgsl.js';
import { linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// vertices this close, relative to the size of the scene, and with normals this similar share their light
const POSITION_TOLERANCE = 1e-5;
const NORMAL_TOLERANCE = 1e-2;

const _normalMatrix = /* @__PURE__ */ new Matrix3();
const _position = /* @__PURE__ */ new Vector3();
const _normal = /* @__PURE__ */ new Vector3();
const _box = /* @__PURE__ */ new Box3();
const _triangle = /* @__PURE__ */ new Triangle();

const createUint2Texture = array => new LinearDataTexture( array, 2, RGIntegerFormat, UnsignedIntType );

/**
 * Camera for baking the light arriving at the vertices of a scene's meshes into a `bakedLight` attribute, which can be used
 * as a material's `lightMapNode`. Call `updateAttributes` after `WebGPUPathTracer.renderSample` to write the light so far.
 *
 * Each pixel is a corner of a triangle, and gathers the light around it. The path tracer is resized to fit them, so turn its
 * `synchronizeRenderSize` and `renderToCanvas` off.
 *
 * Only the front of double sided meshes is baked. Meshes need their own geometry to hold their light. Instanced and batched
 * meshes affect the light but don't get an attribute.
 */
export class VertexLightCamera extends Camera {

	constructor() {

		super();

		// the object and index of each triangle
		this._triangles = texture( createUint2Texture( new Uint32Array( 2 ) ) );
		this._triangleCount = uniform( 0, 'uint' );

		// where each mesh's vertices start in the kernel's list
		this._vertexStarts = new Map();
		this._kernel = new VertexLightKernel();
		this._bvhData = null;

	}

	getCameraRayFn() {

		const objectsStorage = contextProxy( 'bvhData.storage.objects' );
		const materialsStorage = contextProxy( 'shadingModel.storage.materials' );
		const getTriangleIndicesFn = contextProxyFn( 'bvhData.fns.getTriangleIndices' );
		const getVertexPositionFn = contextProxyFn( 'bvhData.fns.getVertexPosition' );
		const sampleTrianglePointFn = contextProxyFn( 'bvhData.fns.sampleTrianglePoint' );

		// a random point on the triangle, more often near its corner
		const getBarycoordFn = wgslTagFn/* wgsl */`
			fn getCornerBarycoord( corner: u32, sample: vec2f ) -> vec3f {

				let weight = 0.5 - sin( asin( 1.0 - 2.0 * sample.x ) / 3.0 );
				var result: vec3f;
				result[ corner ] = weight;
				result[ ( corner + 1u ) % 3u ] = ( 1.0 - weight ) * sample.y;
				result[ ( corner + 2u ) % 3u ] = ( 1.0 - weight ) * ( 1.0 - sample.y );
				return result;

			}
		`;

		return {

			// TODO: leave out the samples in a cutout's holes, which needs a way to skip a sample
			surfaceFn: wgslTagFn/* wgsl */`
				fn getCornerSurface( pixel: vec2u, sample: vec2f, resolution: vec2f, surface: ptr<function, ${ cameraSurfaceStruct }> ) -> bool {

					let index = pixel.y * u32( resolution.x ) + pixel.x;
					let triangle = index / 3u;
					if ( triangle >= ${ this._triangleCount } ) {

						return false;

					}

					let ids = ${ linearTextureLoadUintFn }( ${ this._triangles }, triangle ).rg;
					let objectInfo = ${ objectsStorage }[ ids.x ];
					let offset = objectInfo.attributesOffset;
					let indices = ${ getTriangleIndicesFn }( ids.y, objectInfo.indexOffset );
					let barycoord = ${ getBarycoordFn }( index % 3u, sample );
					let vertexData = ${ sampleTrianglePointFn }( barycoord, indices, offset );

					// the normal of the side that's rendered, the front if both are
					let a = ${ getVertexPositionFn }( indices.x, offset );
					let b = ${ getVertexPositionFn }( indices.y, offset );
					let c = ${ getVertexPositionFn }( indices.z, offset );
					let side = select( 1.0, - 1.0, ${ materialsStorage }[ objectInfo.materialIndex ].side < 0.0 );
					let normalMatrix = transpose( objectInfo.inverseMatrixWorld );
					let faceNormal = side * normalize( ( normalMatrix * vec4f( cross( b - a, c - a ), 0.0 ) ).xyz );
					let normal = normalize( ( normalMatrix * vec4f( vertexData.normal.xyz, 0.0 ) ).xyz );

					surface.position = ( objectInfo.matrixWorld * vec4f( vertexData.position.xyz, 1.0 ) ).xyz;
					surface.normal = select( normal, - normal, dot( normal, faceNormal ) < 0.0 );
					surface.faceNormal = faceNormal;
					return true;

				}
			`,

			// called when the scene, camera or size changes
			update: pathTracer => {

				const { bvhData } = pathTracer._context;
				if ( bvhData.bvh !== null && bvhData !== this._bvhData ) {

					this._bvhData = bvhData;
					this._updateVertices( pathTracer.scene );

				}

				const width = Math.max( Math.ceil( Math.sqrt( 3 * this._triangleCount.value ) ), 1 );
				pathTracer.setSize( width, width );
				return false;

			},
		};

	}

	/**
	 * Writes the light baked so far to the meshes' attributes.
	 *
	 * @param {WebGPUPathTracer} pathTracer - The path tracer rendering with this camera.
	 */
	updateAttributes( pathTracer ) {

		// the low res preview has fewer pixels than the corners
		if ( pathTracer.lowResMode ) {

			return;

		}

		const { _kernel } = this;
		_kernel.outputTarget = pathTracer._pathTracer.outputTarget;
		_kernel.sampleCountTarget = pathTracer._pathTracer.sampleCountTarget;
		this._vertexStarts.forEach( ( vertexStart, { geometry } ) => {

			const { bakedLight } = geometry.attributes;
			_kernel.vertexStart = vertexStart;
			_kernel.vertexCount = bakedLight.count;
			_kernel.target = bakedLight;
			pathTracer._renderer.compute( _kernel.kernel, _kernel.getDispatchSize( bakedLight.count ) );

		} );

	}

	dispose() {

		this._kernel.dispose();
		this._disposeTextures();

	}

	_disposeTextures() {

		this._triangles.value.dispose();
		this._kernel.cornerRanges.dispose();
		this._kernel.corners.dispose();

	}

	// lists the meshes' triangles, and the triangle corners around each vertex
	_updateVertices( scene ) {

		const { _bvhData, _vertexStarts, _kernel } = this;
		const indexData = _bvhData.storage.geometry.proxyNode.value.array;
		_box.setFromObject( scene );
		const positionScale = 1 / ( POSITION_TOLERANCE * _box.getSize( _position ).length() );

		// the corners around each vertex, in a list shared by the vertices at the same place
		const cornerLists = new Map();
		const vertices = [];
		const triangles = [];
		_vertexStarts.clear();
		for ( const { object, objectIndex, indexOffset, primitiveOffset, primitiveCount } of _bvhData.getAllObjectInfo() ) {

			if ( object.isInstancedMesh || object.isBatchedMesh ) {

				continue;

			}

			// the objects of a mesh's groups share its vertices
			const { geometry, matrixWorld } = object;
			if ( ! _vertexStarts.has( object ) ) {

				_vertexStarts.set( object, vertices.length );
				_normalMatrix.getNormalMatrix( matrixWorld );

				const { normal } = geometry.attributes;
				for ( let i = 0; i < normal.count; i ++ ) {

					object.getVertexPosition( i, _position ).applyMatrix4( matrixWorld ).multiplyScalar( positionScale ).round();
					_normal.fromBufferAttribute( normal, i ).applyNormalMatrix( _normalMatrix ).divideScalar( NORMAL_TOLERANCE ).round();
					const key = [ ..._position, ..._normal ].join();
					if ( ! cornerLists.has( key ) ) {

						cornerLists.set( key, [] );

					}

					vertices.push( cornerLists.get( key ) );

				}

				// the attributes are kept between bakes
				if ( geometry.attributes.bakedLight?.count !== normal.count ) {

					geometry.setAttribute( 'bakedLight', new StorageBufferAttribute( normal.count, 4 ) );

				}

			}

			const { a, b, c } = _triangle;
			for ( let i = primitiveOffset; i < primitiveOffset + primitiveCount; i ++ ) {

				const indices = indexData.subarray( indexOffset + 3 * i, indexOffset + 3 * i + 3 );
				[ a, b, c ].forEach( ( corner, j ) => object.getVertexPosition( indices[ j ], corner ).applyMatrix4( matrixWorld ) );

				const area = _triangle.getArea();
				const pixel = 3 * triangles.length;
				indices.forEach( ( index, j ) => vertices[ _vertexStarts.get( object ) + index ].push( { pixel: pixel + j, area } ) );
				triangles.push( [ objectIndex, i ] );

			}

		}

		// the pixel and triangle area of each corner, one list after another, and where each vertex's list starts and ends
		const corners = new Uint32Array( 6 * triangles.length );
		const cornerAreas = new Float32Array( corners.buffer );
		const ranges = new Map();
		let cornerCount = 0;
		cornerLists.forEach( list => {

			ranges.set( list, [ cornerCount, cornerCount + list.length ] );
			list.forEach( ( { pixel, area } ) => {

				corners[ 2 * cornerCount ] = pixel;
				cornerAreas[ 2 * cornerCount + 1 ] = area;
				cornerCount ++;

			} );

		} );

		this._disposeTextures();
		this._triangles.value = createUint2Texture( Uint32Array.from( triangles.flat() ) );
		this._triangleCount.value = triangles.length;
		_kernel.cornerRanges = createUint2Texture( Uint32Array.from( vertices.flatMap( list => ranges.get( list ) ) ) );
		_kernel.corners = createUint2Texture( corners );

	}

}
