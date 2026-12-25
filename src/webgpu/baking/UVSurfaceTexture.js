/** @import { Object3D, WebGPURenderer } from 'three/webgpu' */
/** @import { PathtracerBVHComputeData } from '../nodes/PathtracerBVHComputeData.js' */
import {
	BackSide,
	FloatType,
	HalfFloatType,
	Mesh,
	NearestFilter,
	OrthographicCamera,
	QuadMesh,
	RendererUtils,
	RenderTarget,
	Scene,
	SkinnedMesh,
	Vector2,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import { MaterialInstance } from '../materials/MaterialInstance.js';
import { UVSurfaceMaterial } from '../materials/UVSurfaceMaterial.js';
import { UVUncoverMaterial } from '../materials/UVUncoverMaterial.js';

// how many times the meshes are shifted between the center and the edge of a texel
const SHIFT_STEPS = 2;

// TODO: support bump maps. The strength of three.js' depends on the size of a texel
const NORMAL_PROPERTIES = [ 'normalMap', 'normalMapType', 'normalScale' ];

let _rendererState;

/**
 * Stores the position and normals of the surface at each texel of a uv atlas, by drawing the meshes at their "uv1".
 *
 * - Position texture: the world position. Alpha is the radius of the texel in world space, or 0 where there's no surface.
 * - Normal texture: the face normal in rg and the shading normal in ba, octahedral encoded.
 *
 * Points are rounded by `UVSurfaceMaterial`, and moved out from inside other objects by `UVUncoverMaterial`.
 *
 * Instanced and batched meshes aren't supported.
 */
export class UVSurfaceTexture {

	constructor() {

		const options = {
			type: FloatType,
			depthBuffer: false,
			generateMipmaps: false,
			minFilter: NearestFilter,
			magFilter: NearestFilter,
		};

		this.renderTarget = new RenderTarget( 1, 1, { ...options, count: 2 } );
		this._uncoveredTarget = new RenderTarget( 1, 1, options );

		const [ drawnPositions, normalTexture ] = this.renderTarget.textures;
		drawnPositions.name = 'position';
		normalTexture.name = 'normal';
		normalTexture.type = HalfFloatType;
		this.positionTexture = this._uncoveredTarget.texture;
		this.normalTexture = normalTexture;
		this._quad = new QuadMesh();

		this._shift = uniform( new Vector2() );
		this._material = new UVSurfaceMaterial( this._shift );
		this._scene = new Scene();
		this._camera = new OrthographicCamera();

	}

	/**
	 * Draws the meshes. Call again when they change.
	 *
	 * @param {WebGPURenderer} renderer
	 * @param {Object3D} root - A mesh or hierarchy whose meshes share one "uv1" atlas.
	 * @param {PathtracerBVHComputeData} bvhData - The path traced scene.
	 * @param {number} width
	 * @param {number} height
	 */
	update( renderer, root, bvhData, width, height ) {

		this.renderTarget.setSize( width, height );
		this._uncoveredTarget.setSize( width, height );
		this._clearScene();

		root.updateWorldMatrix( true, true );
		root.traverse( mesh => {

			if ( ! mesh.isMesh ) {

				return;

			}

			const { geometry, material } = mesh;
			const createMaterial = m => this._createMaterial( m, geometry );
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

		// move the points that are just inside another object outside of it
		const [ drawnPositions, normalTexture ] = this.renderTarget.textures;
		this._quad.material = new UVUncoverMaterial( drawnPositions, normalTexture, bvhData );
		renderer.setRenderTarget( this._uncoveredTarget );
		this._quad.render( renderer );
		this._quad.material.dispose();

		RendererUtils.restoreRendererState( renderer, _rendererState );

	}

	dispose() {

		this._clearScene();
		this._material.dispose();
		this.renderTarget.dispose();
		this._uncoveredTarget.dispose();

	}

	// creates an instance of the shared material with the source's normal settings
	_createMaterial( source, geometry ) {

		const { normalNode = null } = source;
		const material = new MaterialInstance( this._material );
		material.normalNode = normalNode;
		material.surfaceSide = source.side === BackSide ? - 1 : 1;
		material.isFlat = Boolean( source.flatShading ) || ! geometry.hasAttribute( 'normal' );
		for ( const key in source ) {

			// normal nodes can read custom properties with "materialReference"
			const isCustom = normalNode !== null && ! ( key in material );
			if ( isCustom || NORMAL_PROPERTIES.includes( key ) ) {

				material[ key ] = source[ key ];

			}

		}

		return material;

	}

	_clearScene() {

		for ( const { material } of this._scene.children ) {

			[ material ].flat().forEach( m => m.dispose() );

		}

		this._scene.clear();

	}

}
