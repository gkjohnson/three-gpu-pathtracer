/** @import { WebGPUPathTracer } from '../WebGPUPathTracer.js' */
import { Box3, Camera, Matrix3, RGIntegerFormat, StorageBufferAttribute, Triangle, UnsignedIntType, Vector3 } from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import { contextProxy, contextProxyFn, wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { VertexLightKernel } from '../compute/VertexLightKernel.js';
import { cameraSurfaceStruct } from '../nodes/structs.wgsl.js';
import { linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// how closely vertices must match to share their light, with the position relative to the scene's size
const POSITION_TOLERANCE = 1e-5;
const NORMAL_TOLERANCE = 1e-2;

const _normalMatrix = /* @__PURE__ */ new Matrix3();
const _position = /* @__PURE__ */ new Vector3();
const _normal = /* @__PURE__ */ new Vector3();
const _box = /* @__PURE__ */ new Box3();
const _triangle = /* @__PURE__ */ new Triangle();

/**
 * Camera for baking the light at each vertex of a scene's meshes. The light is written to a `bakedLight` attribute, which can
 * be used as a material's `lightMapNode`.
 *
 * Each pixel bakes one corner of a triangle. The camera sets the path tracer's size, so turn off its `synchronizeRenderSize`
 * and `renderToCanvas`.
 *
 * Meshes can't share a geometry, and double sided meshes only bake their front. Instanced and batched meshes aren't baked.
 */
export class VertexLightCamera extends Camera {

	constructor() {

		super();

		// the object index and triangle index of each baked triangle
		const emptyTriangles = new LinearDataTexture( new Uint32Array( 0 ), 2, RGIntegerFormat, UnsignedIntType );
		this._triangles = texture( emptyTriangles );
		this._triangleCount = uniform( 0, 'uint' );

		// the index of each mesh's first vertex in the list of all vertices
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

		// picks a random point on the triangle, favoring points near the corner
		const getBarycoordFn = wgslTagFn/* wgsl */`
			fn getCornerBarycoord( corner: u32, sample: vec2f ) -> vec3f {

				// the inverse of smoothstep
				let weight = 0.5 - sin( asin( 1.0 - 2.0 * sample.x ) / 3.0 );
				var result: vec3f;
				result[ corner ] = weight;
				result[ ( corner + 1u ) % 3u ] = ( 1.0 - weight ) * sample.y;
				result[ ( corner + 2u ) % 3u ] = ( 1.0 - weight ) * ( 1.0 - sample.y );
				return result;

			}
		`;

		return {

			// TODO: skip samples that land in the holes of cutout materials
			surfaceFn: wgslTagFn/* wgsl */`
				fn getCornerSurface( pixel: vec2u, sample: vec2f, resolution: vec2f, surface: ptr<function, ${ cameraSurfaceStruct }> ) -> bool {

					// every three pixels are the corners of a triangle
					let pixelIndex = pixel.y * u32( resolution.x ) + pixel.x;
					let triangle = pixelIndex / 3u;
					let corner = pixelIndex % 3u;
					if ( triangle >= ${ this._triangleCount } ) {

						return false;

					}

					let ids = ${ linearTextureLoadUintFn }( ${ this._triangles }, triangle );
					let objectIndex = ids.x;
					let triangleIndex = ids.y;

					let objectInfo = ${ objectsStorage }[ objectIndex ];
					let offset = objectInfo.attributesOffset;
					let indices = ${ getTriangleIndicesFn }( triangleIndex, objectInfo.indexOffset );
					let barycoord = ${ getBarycoordFn }( corner, sample );
					let vertexData = ${ sampleTrianglePointFn }( barycoord, indices, offset );

					let a = ${ getVertexPositionFn }( indices.x, offset );
					let b = ${ getVertexPositionFn }( indices.y, offset );
					let c = ${ getVertexPositionFn }( indices.z, offset );
					let normalMatrix = transpose( objectInfo.inverseMatrixWorld );
					var faceNormal = normalize( ( normalMatrix * vec4f( cross( b - a, c - a ), 0.0 ) ).xyz );
					var normal = normalize( ( normalMatrix * vec4f( vertexData.normal.xyz, 0.0 ) ).xyz );

					// back sided materials are baked from behind
					let isBackSided = ${ materialsStorage }[ objectInfo.materialIndex ].side < 0.0;
					if ( isBackSided ) {

						faceNormal = - faceNormal;

					}

					if ( dot( normal, faceNormal ) < 0.0 ) {

						normal = - normal;

					}

					surface.position = ( objectInfo.matrixWorld * vec4f( vertexData.position.xyz, 1.0 ) ).xyz;
					surface.normal = normal;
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

				// a square with a pixel for each corner
				const cornerCount = 3 * this._triangleCount.value;
				const size = Math.max( Math.ceil( Math.sqrt( cornerCount ) ), 1 );
				pathTracer.setSize( size, size );
				return false;

			},
		};

	}

	/**
	 * Writes the light baked so far to the meshes' attributes. Call it after `WebGPUPathTracer.renderSample`.
	 *
	 * @param {WebGPUPathTracer} pathTracer - The path tracer rendering with this camera.
	 */
	updateAttributes( pathTracer ) {

		// the low res preview doesn't have a pixel for every corner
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
		this._triangles.value.dispose();

	}

	_updateVertices( scene ) {

		const objects = this._bvhData.getAllObjectInfo().filter( ( { object } ) => {

			return ! object.isInstancedMesh && ! object.isBatchedMesh;

		} );

		// a mesh with several materials has several objects
		const meshes = new Set( objects.map( ( { object } ) => object ) );

		const vertexCorners = this._createCornerLists( scene, meshes );
		this._addTriangles( objects, vertexCorners );
		this._updateKernel( vertexCorners );

	}

	// creates an empty list of corners for each vertex, where matching vertices share one list
	_createCornerLists( scene, meshes ) {

		_box.setFromObject( scene );
		const positionTolerance = POSITION_TOLERANCE * _box.getSize( _position ).length();

		const sharedLists = new Map();
		const vertexCorners = [];
		this._vertexStarts.clear();
		meshes.forEach( mesh => {

			const { geometry, matrixWorld } = mesh;
			const { normal, bakedLight } = geometry.attributes;
			_normalMatrix.getNormalMatrix( matrixWorld );
			this._vertexStarts.set( mesh, vertexCorners.length );
			for ( let i = 0; i < normal.count; i ++ ) {

				mesh.getVertexPosition( i, _position ).applyMatrix4( matrixWorld );
				_normal.fromBufferAttribute( normal, i ).applyNormalMatrix( _normalMatrix );

				// vertices match if they round to the same position and normal
				_position.divideScalar( positionTolerance ).round();
				_normal.divideScalar( NORMAL_TOLERANCE ).round();
				const key = [ ..._position, ..._normal ].join();
				if ( ! sharedLists.has( key ) ) {

					sharedLists.set( key, [] );

				}

				vertexCorners.push( sharedLists.get( key ) );

			}

			// reuse the attribute from the last bake if it fits
			if ( ! bakedLight || bakedLight.count !== normal.count ) {

				geometry.setAttribute( 'bakedLight', new StorageBufferAttribute( normal.count, 4 ) );

			}

		} );

		return vertexCorners;

	}

	// lists the triangles to bake, and adds their corners to the vertices they touch
	_addTriangles( objects, vertexCorners ) {

		const indexData = this._bvhData.storage.geometry.proxyNode.value.array;
		const triangles = [];
		let pixel = 0;
		objects.forEach( ( { object, objectIndex, indexOffset, primitiveOffset, primitiveCount } ) => {

			const vertexStart = this._vertexStarts.get( object );
			for ( let i = 0; i < primitiveCount; i ++ ) {

				const triangleIndex = primitiveOffset + i;
				const indexStart = indexOffset + 3 * triangleIndex;
				const a = indexData[ indexStart ];
				const b = indexData[ indexStart + 1 ];
				const c = indexData[ indexStart + 2 ];

				object.getVertexPosition( a, _triangle.a ).applyMatrix4( object.matrixWorld );
				object.getVertexPosition( b, _triangle.b ).applyMatrix4( object.matrixWorld );
				object.getVertexPosition( c, _triangle.c ).applyMatrix4( object.matrixWorld );
				const area = _triangle.getArea();

				vertexCorners[ vertexStart + a ].push( { pixel, area } );
				vertexCorners[ vertexStart + b ].push( { pixel: pixel + 1, area } );
				vertexCorners[ vertexStart + c ].push( { pixel: pixel + 2, area } );
				pixel += 3;

				triangles.push( objectIndex, triangleIndex );

			}

		} );

		this._triangles.value.dispose();
		this._triangles.value = new LinearDataTexture( new Uint32Array( triangles ), 2, RGIntegerFormat, UnsignedIntType );
		this._triangleCount.value = triangles.length / 2;

	}

	// joins the vertices' lists of corners into one for the kernel
	_updateKernel( vertexCorners ) {

		const pixels = [];
		const areas = [];
		const listRanges = new Map();
		new Set( vertexCorners ).forEach( corners => {

			const start = pixels.length;
			corners.forEach( ( { pixel, area } ) => {

				pixels.push( pixel );
				areas.push( area );

			} );

			listRanges.set( corners, [ start, pixels.length ] );

		} );

		const vertexRanges = vertexCorners.flatMap( corners => listRanges.get( corners ) );
		this._kernel.setCorners( vertexRanges, pixels, areas );

	}

}
