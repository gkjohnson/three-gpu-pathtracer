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

// the shifted draws form a grid over the texel, this many steps from its center to its edge
const SHIFT_STEPS = 2;

// the sine of the angle between a triangle's edges across a texel under which it has no area to take a normal from
const DEGENERATE_EPSILON = 1e-5;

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
 * A texel holds the surface at its center, or the nearest one found within it where no triangle covers the center, so thin
 * triangles aren't missed. Skinned and morphed meshes are drawn in their current pose. Instanced and batched meshes aren't
 * supported, since their copies share the same texels.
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

		this._shift = uniform( new Vector2() );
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

		_rendererState = RendererUtils.resetRendererState( renderer, _rendererState );
		renderer.autoClear = false;
		renderer.setClearColor( 0, 0 );
		renderer.setRenderTarget( this.renderTarget );
		renderer.clear();

		// from the edge of the texel inward, each ring drawing over the last, so the unshifted draw wins where it covers
		for ( let ring = SHIFT_STEPS; ring >= 0; ring -- ) {

			for ( let y = - ring; y <= ring; y ++ ) {

				for ( let x = - ring; x <= ring; x ++ ) {

					if ( Math.max( Math.abs( x ), Math.abs( y ) ) === ring ) {

						// a texel is two units of clip space over the size
						this._shift.value.set( x / ( SHIFT_STEPS * width ), y / ( SHIFT_STEPS * height ) );
						renderer.render( this._scene, this._camera );

					}

				}

			}

		}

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

		material.vertexNode = vec4( uv( 1 ).flipY().mul( 2 ).sub( 1 ).add( this._shift ), 0, 1 );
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
