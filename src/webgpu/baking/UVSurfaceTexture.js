/** @import { Object3D, WebGPURenderer } from 'three/webgpu' */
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

// creates a target with a texture for each name. Only the positions need full precision
function createSurfaceTarget( names ) {

	const target = new RenderTarget( 1, 1, {
		count: names.length,
		type: HalfFloatType,
		depthBuffer: false,
		generateMipmaps: false,
		minFilter: NearestFilter,
		magFilter: NearestFilter,
	} );

	target.textures.forEach( ( texture, i ) => texture.name = names[ i ] );
	target.textures[ 0 ].type = FloatType;
	return target;

}

/**
 * Stores the position and normals of the surface at each texel of a uv atlas, by drawing the meshes at their uvs.
 *
 * - Position texture: the world position. Alpha is the radius of the texel in world space, or 0 where there's no surface.
 * - Normal texture: the face normal in rg and the shading normal in ba, octahedral encoded.
 *
 * Points are moved onto the curve of smooth surfaces and out of other objects by `UVUncoverMaterial`.
 *
 * Instanced and batched meshes aren't supported.
 */
export class UVSurfaceTexture {

	constructor() {

		this.renderTarget = createSurfaceTarget( [ 'position', 'normal' ] );
		[ this.positionTexture, this.normalTexture ] = this.renderTarget.textures;

		this._shift = uniform( new Vector2() );
		this._material = new UVSurfaceMaterial( this._shift );
		this._scene = new Scene();
		this._camera = new OrthographicCamera();

	}

	/**
	 * Draws the meshes. Call again when they change.
	 *
	 * @param {WebGPURenderer} renderer
	 * @param {Object3D} root - A mesh or hierarchy whose meshes share one uv atlas.
	 * @param {Object} context - The path tracer's kernel context.
	 * @param {Vector2} resolution - The size of the atlas in texels.
	 * @param {number} channel - The uv set of the atlas, 1 for "uv1".
	 */
	update( renderer, root, context, resolution, channel ) {

		this.renderTarget.setSize( resolution.x, resolution.y );
		this._material.uvChannel = channel;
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

		// holds the points until they're moved onto the curve and out of other objects
		const tempTarget = createSurfaceTarget( [ 'position', 'normal', 'curveOffset' ] );
		tempTarget.setSize( resolution.x, resolution.y );

		_rendererState = RendererUtils.resetRendererState( renderer, _rendererState );
		renderer.autoClear = false;
		renderer.setClearColor( 0, 0 );
		renderer.setRenderTarget( tempTarget );
		renderer.clear();

		// Draw the meshes shifted by parts of a texel so thin triangles aren't missed. The unshifted draw is last so it wins.
		for ( let ring = SHIFT_STEPS; ring >= 0; ring -- ) {

			for ( let y = - ring; y <= ring; y ++ ) {

				for ( let x = - ring; x <= ring; x ++ ) {

					if ( Math.max( Math.abs( x ), Math.abs( y ) ) === ring ) {

						// up to half a texel, in clip space
						this._shift.value.set( x, y ).divide( resolution ).divideScalar( SHIFT_STEPS );
						renderer.render( this._scene, this._camera );

					}

				}

			}

		}

		// move the points
		const quad = new QuadMesh( new UVUncoverMaterial( ...tempTarget.textures, context ) );
		renderer.setRenderTarget( this.renderTarget );
		quad.render( renderer );
		quad.material.dispose();
		tempTarget.dispose();

		RendererUtils.restoreRendererState( renderer, _rendererState );

	}

	dispose() {

		this._clearScene();
		this._material.dispose();
		this.renderTarget.dispose();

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
