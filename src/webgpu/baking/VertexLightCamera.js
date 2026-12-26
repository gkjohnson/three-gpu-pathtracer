/** @import { Object3D } from 'three/webgpu' */
/** @import { WebGPUPathTracer } from '../WebGPUPathTracer.js' */
import {
	BackSide,
	BufferGeometry,
	Camera,
	Float32BufferAttribute,
	FloatType,
	Matrix3,
	RGBAFormat,
	RGBAIntegerFormat,
	StorageBufferAttribute,
	Triangle,
	UnsignedIntType,
	Vector3,
} from 'three/webgpu';
import { texture, uniform } from 'three/tsl';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { LinearDataTexture } from '../LinearDataTexture.js';
import { VertexLightKernel } from '../compute/VertexLightKernel.js';
import { cameraSurfaceStruct } from '../nodes/structs.wgsl.js';
import { linearTextureLoadFn, linearTextureLoadUintFn } from '../nodes/utils.wgsl.js';

// how closely vertices must match to share their light, with the position relative to the size of the baked meshes
const POSITION_TOLERANCE = 1e-5;
const NORMAL_TOLERANCE = 1e-2;

const _normalMatrix = /* @__PURE__ */ new Matrix3();
const _position = /* @__PURE__ */ new Vector3();
const _normal = /* @__PURE__ */ new Vector3();
const _size = /* @__PURE__ */ new Vector3();
const _triangle = /* @__PURE__ */ new Triangle();

/**
 * Camera for baking the light at each vertex of a set of meshes. The light is written to a `bakedLight` attribute, which can
 * be used as a material's `lightMapNode`. The meshes don't have to be in the scene the light comes from.
 *
 * Each pixel bakes one corner of a triangle, and the camera sets the path tracer's size to fit them. Turn off the path
 * tracer's `synchronizeRenderSize`, `renderToCanvas` and `dynamicLowRes`.
 *
 * Meshes need normals and can't share a geometry. Instanced and batched meshes aren't baked. Double sided meshes only bake
 * their front, so add a flipped copy of the triangles to bake both sides.
 */
export class VertexLightCamera extends Camera {

	/**
	 * @param {Object3D} root - The meshes to bake.
	 */
	constructor( root ) {

		super();

		this.root = root;

		// the world position and normal of each vertex
		const emptyPositions = new LinearDataTexture( new Float32Array( 0 ), 4, RGBAFormat, FloatType );
		const emptyNormals = new LinearDataTexture( new Float32Array( 0 ), 4, RGBAFormat, FloatType );
		this._positions = texture( emptyPositions );
		this._normals = texture( emptyNormals );

		// the three vertices of each triangle
		const emptyTriangles = new LinearDataTexture( new Uint32Array( 0 ), 4, RGBAIntegerFormat, UnsignedIntType );
		this._triangles = texture( emptyTriangles );
		this._triangleCount = uniform( 0, 'uint' );

		// the index of each mesh's first vertex
		this._vertexStarts = new Map();
		this._kernel = new VertexLightKernel();
		this._isResizing = false;

	}

	getCameraRayFn() {

		const { _positions, _normals, _triangles, _triangleCount } = this;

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
					if ( triangle >= ${ _triangleCount } ) {

						return false;

					}

					let vertices = ${ linearTextureLoadUintFn }( ${ _triangles }, triangle );
					let positionA = ${ linearTextureLoadFn }( ${ _positions }, vertices.x ).xyz;
					let positionB = ${ linearTextureLoadFn }( ${ _positions }, vertices.y ).xyz;
					let positionC = ${ linearTextureLoadFn }( ${ _positions }, vertices.z ).xyz;
					let normalA = ${ linearTextureLoadFn }( ${ _normals }, vertices.x ).xyz;
					let normalB = ${ linearTextureLoadFn }( ${ _normals }, vertices.y ).xyz;
					let normalC = ${ linearTextureLoadFn }( ${ _normals }, vertices.z ).xyz;

					let barycoord = ${ getBarycoordFn }( corner, sample );
					let position = barycoord.x * positionA + barycoord.y * positionB + barycoord.z * positionC;
					let faceNormal = normalize( cross( positionB - positionA, positionC - positionA ) );
					var normal = normalize( barycoord.x * normalA + barycoord.y * normalB + barycoord.z * normalC );
					if ( dot( normal, faceNormal ) < 0.0 ) {

						normal = - normal;

					}

					surface.position = position;
					surface.normal = normal;
					surface.faceNormal = faceNormal;
					return true;

				}
			`,

			// called when the scene, camera or size changes
			update: pathTracer => {

				// resizing the path tracer calls this again
				if ( this._isResizing ) {

					return false;

				}

				this._updateGeometry();

				// a square with a pixel for each corner
				const cornerCount = 3 * _triangleCount.value;
				const size = Math.max( Math.ceil( Math.sqrt( cornerCount ) ), 1 );
				this._isResizing = true;
				pathTracer.setSize( size, size );
				this._isResizing = false;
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

		this._positions.value.dispose();
		this._normals.value.dispose();
		this._triangles.value.dispose();

	}

	// reads the meshes to bake
	_updateGeometry() {

		const { root } = this;
		const meshes = [];
		root.updateWorldMatrix( true, true );
		root.traverse( object => {

			if ( object.isMesh && ! object.isInstancedMesh && ! object.isBatchedMesh ) {

				meshes.push( object );

			}

		} );

		const { positions, normals } = this._readVertices( meshes );
		const { triangles, corners } = this._readTriangles( meshes, positions );
		const mergedVertices = this._mergeVertices( positions, normals );
		this._updateKernel( corners, mergedVertices );

		this._disposeTextures();
		this._positions.value = new LinearDataTexture( new Float32Array( positions ), 4, RGBAFormat, FloatType );
		this._normals.value = new LinearDataTexture( new Float32Array( normals ), 4, RGBAFormat, FloatType );
		this._triangles.value = new LinearDataTexture( new Uint32Array( triangles ), 4, RGBAIntegerFormat, UnsignedIntType );
		this._triangleCount.value = triangles.length / 4;

	}

	// lists the world position and normal of each vertex, and adds the attributes their light is written to
	_readVertices( meshes ) {

		const positions = [];
		const normals = [];
		this._vertexStarts.clear();
		meshes.forEach( mesh => {

			const { geometry, matrixWorld } = mesh;
			const { position, bakedLight } = geometry.attributes;
			this._vertexStarts.set( mesh, positions.length / 4 );
			_normalMatrix.getNormalMatrix( matrixWorld );
			for ( let i = 0; i < position.count; i ++ ) {

				mesh.getVertexAttribute( 'position', i, _position ).applyMatrix4( matrixWorld );
				mesh.getVertexAttribute( 'normal', i, _normal ).applyNormalMatrix( _normalMatrix );
				positions.push( _position.x, _position.y, _position.z, 0 );
				normals.push( _normal.x, _normal.y, _normal.z, 0 );

			}

			// reuse the attribute from the last bake if it fits
			if ( ! bakedLight || bakedLight.count !== position.count ) {

				bakedLight?.dispose();
				geometry.setAttribute( 'bakedLight', new StorageBufferAttribute( position.count, 4 ) );

			}

		} );

		return { positions, normals };

	}

	// lists the vertices of each triangle, and the vertex, pixel and triangle area of each corner
	_readTriangles( meshes, positions ) {

		const triangles = [];
		const corners = [];
		meshes.forEach( mesh => {

			const { geometry, material, matrixWorld } = mesh;
			const { index, attributes } = geometry;
			const vertexStart = this._vertexStarts.get( mesh );
			const indexCount = index ? index.count : attributes.position.count;
			const isMirrored = matrixWorld.determinant() < 0;

			const materials = Array.isArray( material ) ? material : [ material ];
			const groups = Array.isArray( material ) ? geometry.groups : [ { start: 0, count: indexCount, materialIndex: 0 } ];
			groups.forEach( ( { start, count, materialIndex } ) => {

				const isBackSided = materials[ materialIndex ].side === BackSide;
				const end = Math.min( start + count, indexCount );
				for ( let i = start; i < end; i += 3 ) {

					const a = vertexStart + ( index ? index.getX( i ) : i );
					let b = vertexStart + ( index ? index.getX( i + 1 ) : i + 1 );
					let c = vertexStart + ( index ? index.getX( i + 2 ) : i + 2 );

					// order the vertices so the triangle faces the side that's baked
					if ( isBackSided !== isMirrored ) {

						[ b, c ] = [ c, b ];

					}

					_triangle.a.fromArray( positions, 4 * a );
					_triangle.b.fromArray( positions, 4 * b );
					_triangle.c.fromArray( positions, 4 * c );
					const area = _triangle.getArea();

					// a triangle without area has no normal
					if ( area === 0 ) {

						continue;

					}

					const pixel = corners.length;
					corners.push( { vertex: a, pixel, area } );
					corners.push( { vertex: b, pixel: pixel + 1, area } );
					corners.push( { vertex: c, pixel: pixel + 2, area } );
					triangles.push( a, b, c, 0 );

				}

			} );

		} );

		return { triangles, corners };

	}

	// returns the index of the merged vertex each vertex belongs to
	_mergeVertices( positions, normals ) {

		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new Float32BufferAttribute( positions, 4 ) );
		geometry.setAttribute( 'normal', new Float32BufferAttribute( normals, 4 ) );

		// scale the positions so the same tolerance fits both
		geometry.computeBoundingBox();
		const size = geometry.boundingBox.getSize( _size ).length();
		const scale = NORMAL_TOLERANCE / ( POSITION_TOLERANCE * size );
		geometry.scale( scale, scale, scale );

		return mergeVertices( geometry, NORMAL_TOLERANCE ).index.array;

	}

	// lists the corners that touch each merged vertex for the kernel
	_updateKernel( corners, mergedVertices ) {

		const cornerLists = [];
		mergedVertices.forEach( mergedVertex => cornerLists[ mergedVertex ] = [] );
		corners.forEach( corner => cornerLists[ mergedVertices[ corner.vertex ] ].push( corner ) );

		const pixels = [];
		const areas = [];
		const mergedRanges = cornerLists.map( list => {

			const start = pixels.length;
			list.forEach( ( { pixel, area } ) => {

				pixels.push( pixel );
				areas.push( area );

			} );

			return [ start, pixels.length ];

		} );

		const ranges = [];
		mergedVertices.forEach( mergedVertex => ranges.push( ...mergedRanges[ mergedVertex ] ) );
		this._kernel.setCorners( ranges, pixels, areas );

	}

}
