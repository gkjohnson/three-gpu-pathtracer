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
	faceDirection, modelNormalMatrix, modelWorldMatrix, mrt, normalWorld, packNormalToOctahedral, positionLocal, positionWorld,
	uniform, uv, vec4,
} from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

// how many times the meshes are shifted between the center and the edge of a texel
const SHIFT_STEPS = 2;

// triangles thinner than this have no usable normal
const DEGENERATE_EPSILON = 1e-5;

// places a vertex at its uv
const getAtlasPositionFn = wgslTagFn/* wgsl */`
	fn getAtlasPosition( uv: vec2f, shift: vec2f ) -> vec4f {

		let position = vec2f( uv.x, 1.0 - uv.y ) * 2.0 - 1.0;
		return vec4f( position + shift, 0.0, 1.0 );

	}
`;

// gets the normal of the flat triangle in world space
const getFaceNormalFn = wgslTagFn/* wgsl */`
	fn getFaceNormal( localPosition: vec3f, normalMatrix: mat3x3f, worldMatrix: mat4x4f, faceDirection: f32 ) -> vec3f {

		let dx = dpdx( localPosition );
		let dy = - dpdy( localPosition );
		let localNormal = cross( dx, dy );

		// skip triangles with no area
		if ( length( localNormal ) <= ${ DEGENERATE_EPSILON } * length( dx ) * length( dy ) ) {

			discard;

		}

		// the triangle can be flipped in the atlas or by a mirrored object
		let winding = faceDirection * sign( determinant( worldMatrix ) );
		return winding * normalize( normalMatrix * normalize( localNormal ) );

	}
`;

let _rendererState;

/**
 * Stores the position and normals of the surface at each texel of a uv atlas, by drawing the meshes at their "uv1".
 *
 * - Position texture: the world position. Alpha is 1 where there's a surface.
 * - Normal texture: the face normal in rg and the shading normal in ba, octahedral encoded.
 *
 * Instanced and batched meshes aren't supported.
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
	 * Draws the meshes. Call again when they change.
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

		// Draw the meshes shifted by parts of a texel so thin triangles aren't missed. The unshifted draw is last so it wins.
		for ( let ring = SHIFT_STEPS; ring >= 0; ring -- ) {

			for ( let y = - ring; y <= ring; y ++ ) {

				for ( let x = - ring; x <= ring; x ++ ) {

					if ( Math.max( Math.abs( x ), Math.abs( y ) ) === ring ) {

						// up to half a texel, in clip space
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

	// creates a copy of the material that outputs the position and normals
	_createMaterial( renderer, source, geometry ) {

		const material = source.isNodeMaterial ? source.clone() : renderer.library.fromMaterial( source );

		// triangles can face either way in the atlas
		material.side = DoubleSide;
		material.flatShading = false;
		material.transparent = false;
		material.blending = NoBlending;
		material.depthTest = false;
		material.depthWrite = false;

		// back sided surfaces are lit from behind
		const side = source.side === BackSide ? - 1 : 1;
		const isFlat = source.flatShading || ! geometry.hasAttribute( 'normal' );
		const faceNormal = getFaceNormalFn( positionLocal, modelNormalMatrix, modelWorldMatrix, faceDirection ).mul( side ).toVar();

		// three.js flips "normalWorld" on back faces, so flip it back
		const normal = isFlat ? faceNormal : normalWorld.mul( faceDirection ).mul( side );

		material.vertexNode = getAtlasPositionFn( uv( 1 ), this._shift );
		material.fragmentNode = mrt( {
			position: vec4( positionWorld, 1 ),
			normal: vec4( packNormalToOctahedral( faceNormal ), packNormalToOctahedral( normal ) ),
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
