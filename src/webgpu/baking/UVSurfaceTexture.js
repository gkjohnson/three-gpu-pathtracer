/** @import { Object3D, WebGPURenderer } from 'three/webgpu' */
import {
	BackSide,
	DoubleSide,
	FloatType,
	HalfFloatType,
	Mesh,
	NearestFilter,
	NoBlending,
	OrthographicCamera,
	RendererUtils,
	RenderTarget,
	Scene,
	SkinnedMesh,
	Vector2,
} from 'three/webgpu';
import {
	Discard, Fn, determinant, faceDirection, modelNormalMatrix, modelWorldMatrix, mrt, normalWorld, positionLocal, positionWorld,
	uniform, uv, vec4,
} from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// the draws that find every texel a triangle touches before the first sample
const COVERAGE_DRAWS = 16;

// the sine of the angle between a triangle's edges across a texel under which it has no area to take a normal from
const DEGENERATE_EPSILON = 1e-5;

// the R2 sequence, which spreads the draws evenly over a texel
const R2_X = 0.7548776662466927;
const R2_Y = 0.5698402909980532;

const octEncode = wgslTagFn/* wgsl */`
	fn octEncode( n: vec3f ) -> vec2f {

		let p = n.xy / ( abs( n.x ) + abs( n.y ) + abs( n.z ) );
		let folded = ( 1.0 - abs( p.yx ) ) * select( vec2f( - 1.0 ), vec2f( 1.0 ), p >= vec2f( 0.0 ) );
		return select( folded, p, n.z >= 0.0 );

	}
`;

let _rendererState;

/**
 * The surface under each texel of a uv atlas, from drawing meshes in their "uv1" space with their own materials' normals.
 * The first texture holds the world position, with an alpha of one where a triangle covers the texel, and the second the face
 * normal and the shading normal, each octahedral encoded. Texel row 0 is v = 0.
 *
 * Every draw shifts the meshes by a part of a texel and keeps what's there where nothing is drawn, so a texel sees each of
 * the triangles that touch it over time and stays covered once one has. Skinned and morphed meshes are drawn in their current
 * pose. Instanced and batched meshes aren't supported, since their copies share the same texels.
 */
export class UVSurfaceTexture {

	constructor() {

		this.renderTarget = new RenderTarget( 1, 1, {
			count: 2,
			type: FloatType,
			depthBuffer: false,
			generateMipmaps: false,
			minFilter: NearestFilter,
			magFilter: NearestFilter,
		} );

		const [ positionTexture, normalTexture ] = this.renderTarget.textures;
		positionTexture.name = 'position';
		normalTexture.name = 'normal';
		normalTexture.type = HalfFloatType;
		this.positionTexture = positionTexture;
		this.normalTexture = normalTexture;

		this._jitter = uniform( new Vector2() );
		this._drawCount = 0;
		this._scene = new Scene();
		this._camera = new OrthographicCamera();

	}

	/**
	 * Draws the surfaces of the meshes at the given size. Call it again after moving or changing them.
	 *
	 * @param {WebGPURenderer} renderer
	 * @param {Object3D} root - A mesh or hierarchy whose meshes share one "uv1" atlas.
	 * @param {number} width
	 * @param {number} height
	 */
	update( renderer, root, width, height ) {

		this.renderTarget.setSize( width, height );
		this._clearScene();

		root.updateWorldMatrix( true, true );
		root.traverse( mesh => {

			if ( ! mesh.isMesh ) {

				return;

			}

			const { geometry, material } = mesh;
			const createMaterial = m => this._createMaterial( renderer, m, geometry );
			const proxyMaterial = Array.isArray( material ) ? material.map( createMaterial ) : createMaterial( material );
			const proxy = mesh.isSkinnedMesh ? new SkinnedMesh( geometry, proxyMaterial ) : new Mesh( geometry, proxyMaterial );
			if ( mesh.isSkinnedMesh ) {

				proxy.bindMode = mesh.bindMode;
				proxy.bind( mesh.skeleton, mesh.bindMatrix );

			}

			proxy.morphTargetInfluences = mesh.morphTargetInfluences;
			proxy.matrix.copy( mesh.matrixWorld );
			proxy.matrixAutoUpdate = false;
			proxy.frustumCulled = false;
			this._scene.add( proxy );

		} );

		this._drawCount = 0;
		for ( let i = 0; i < COVERAGE_DRAWS; i ++ ) {

			this.draw( renderer );

		}

	}

	/**
	 * Draws the surfaces again at the next position within the texels.
	 *
	 * @param {WebGPURenderer} renderer
	 */
	draw( renderer ) {

		const { renderTarget, _jitter, _scene, _camera } = this;
		const { width, height } = renderTarget;
		const index = this._drawCount ++;
		_jitter.value.set( ( index * R2_X ) % 1 - 0.5, ( index * R2_Y ) % 1 - 0.5 );
		_jitter.value.multiplyScalar( 2 );
		_jitter.value.x /= width;
		_jitter.value.y /= height;

		_rendererState = RendererUtils.resetRendererState( renderer, _rendererState );
		renderer.autoClear = false;
		renderer.setClearColor( 0, 0 );
		renderer.setRenderTarget( renderTarget );
		if ( index === 0 ) {

			renderer.clear();

		}

		renderer.render( _scene, _camera );
		RendererUtils.restoreRendererState( renderer, _rendererState );

	}

	dispose() {

		this._clearScene();
		this.renderTarget.dispose();

	}

	// the mesh's material, writing its surface to the texture instead
	_createMaterial( renderer, source, geometry ) {

		const material = source.isNodeMaterial ? source.clone() : renderer.library.fromMaterial( source );

		// the side a triangle faces in the atlas says nothing about the scene, so both are drawn
		material.side = DoubleSide;
		material.flatShading = false;
		material.transparent = false;
		material.blending = NoBlending;
		material.depthTest = false;
		material.depthWrite = false;

		// a back sided surface is seen, and so lit, from behind
		const side = source.side === BackSide ? - 1 : 1;

		// The triangle normal, since the vertex normals can bend past it on thin edges. "faceDirection" undoes the way
		// the triangle winds in the atlas, and the determinant how three.js swaps it for mirrored objects. Triangles with
		// no area in the scene have none, so they're left out
		const faceNormal = Fn( () => {

			const dx = positionLocal.dFdx().toVar();
			const dy = positionLocal.dFdy().toVar();
			const normal = dx.cross( dy ).toVar();
			Discard( normal.length().lessThanEqual( dx.length().mul( dy.length() ).mul( DEGENERATE_EPSILON ) ) );

			const winding = faceDirection.mul( determinant( modelWorldMatrix ).sign() );
			return modelNormalMatrix.mul( normal.normalize() ).normalize().mul( winding ).mul( side );

		} )().toVar();

		// three.js turns the normals of double sided surfaces toward the camera, which "faceDirection" undoes
		const isFlat = source.flatShading || ! geometry.hasAttribute( 'normal' );
		const normal = isFlat ? faceNormal : normalWorld.mul( faceDirection ).mul( side );

		material.vertexNode = vec4( uv( 1 ).flipY().mul( 2 ).sub( 1 ).add( this._jitter ), 0, 1 );
		material.fragmentNode = mrt( {
			position: vec4( positionWorld, 1 ),
			normal: vec4( octEncode( faceNormal ), octEncode( normal ) ),
		} );
		return material;

	}

	_clearScene() {

		for ( const { material } of this._scene.children ) {

			[ material ].flat().forEach( m => m.dispose() );

		}

		this._scene.clear();

	}

}
