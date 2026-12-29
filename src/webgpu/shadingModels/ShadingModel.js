/** @import { WebGPURenderer } from 'three/webgpu' */
import { RepeatWrapping, ClampToEdgeWrapping, MirroredRepeatWrapping, NearestFilter, SRGBColorSpace, StorageBufferAttribute, StructTypeNode } from 'three/webgpu';
import { storage } from 'three/tsl';
import { wgslTagFn, proxyFn, contextProxy } from 'three-mesh-bvh/webgpu';
import { NodeProxyObject } from '../nodes/NodeProxyObject.js';
import { ColorSpaceAtlasTexture } from '../ColorSpaceAtlasTexture.js';
import { rand2, RNG_INDEX_SCATTER_DIRECTION } from '../nodes/random.wgsl.js';
import { diffuseDirectionFunc } from '../nodes/sampling.wgsl.js';
import { hitRecordStruct, scatterRecordStruct, materialMediumStruct, SCATTER_DIFFUSE } from '../nodes/structs.wgsl.js';
import { getBasisFromNormalFunc } from '../nodes/utils.wgsl.js';
import { getTextureKey } from '../../core/utils/sceneUpdateUtils.js';
import { MaterialFeatures } from '../../uniforms/MaterialsTexture.js';

function encodeTextureWrap( wrap ) {

	switch ( wrap ) {

		case RepeatWrapping:
			return 0;
		case ClampToEdgeWrapping:
			return 1;
		case MirroredRepeatWrapping:
			return 2;
		default:
			return 0;

	}

}

const materialStruct = new StructTypeNode( {
	color: 'vec3',
}, 'Material' );

// the fields the kernels read
const surfaceRecordStruct = new StructTypeNode( {
	faceNormal: 'vec3f',
	normal: 'vec3f',
	color: 'vec3f',
	emission: 'vec3f',
	opacity: 'f32',
}, 'SurfaceRecord' );

/**
 * Defines how the pathtracer interprets the scene's materials. The base model renders each material's color as an
 * opaque, double sided, diffuse surface. See GLTFShadingModel for the full glTF material.
 *
 * The ray traversal, medium stack and kernels read the materials only through the "fns" below, so a custom material
 * struct only needs the fields its functions read.
 *
 * A custom surface record struct must be named "SurfaceRecord" and keep the fields the kernels read: "normal",
 * "color", "emission" and "opacity", along with any its functions read. Cameras that give the first surface also need
 * "faceNormal".
 *
 * The kernels read the "structs", "storage" and "fns" members through the node context as "shadingModel".
 * @private
 */
export class ShadingModel {

	constructor() {

		// members are accessed through proxy nodes so they can be referenced up front and keep working
		// across rebuilds, like BVHComputeData
		this.structs = new NodeProxyObject( { material: null, surfaceRecord: null } );
		this.storage = new NodeProxyObject( { materials: null } );
		this.fns = new NodeProxyObject( {
			sampleTexel: null,
			getTextureSize: null,
			getSurfaceRecord: null,
			initSurfaceRecord: null,
			bsdfSample: null,
			bsdfEvalPdf: null,
			getHitOpacity: null,
			getHitTransmission: null,
			getHitEmission: null,
			getMaterialMedium: null,
			applyDispersion: null,
			isAuxSurface: null,
			isMatte: null,
			getReflectance: null,
		}, proxyFn );
		this.textureAtlas = new ColorSpaceAtlasTexture();
		this.features = new MaterialFeatures();
		this.materials = [];
		this.materialsMap = new Map();
		this.textures = [];
		this.texturesMap = new Map();

		// the "MaterialGraphs" building node materials' graphs for the outputs below, if the model supports them. The
		// "MATERIAL_GRAPHS" feature is enabled when a material has any
		this.materialGraphs = null;

		// the graph outputs the surface record supports, e.g. { property: 'colorNode', field: 'color', type: 'vec3' }.
		// An optional "transform" converts the graph before it's written. An optional "write" replaces the plain assignment,
		// as WGSL writing the graph's "value" to the surface record "surf"
		// TODO: merge "transform" and "write" into one. They're separate because WGSL writes can't reach global nodes,
		// like the camera matrix the normals are converted with
		this.materialGraphOutputs = [];

		// the three.js material properties later graphs read, as WGSL reading the surface record "surf", e.g.
		// { node: metalness, type: 'float', read: 'surf.metalness' }
		this.materialGraphProperties = [];

	}

	/**
	 *
	 * Called once per material
	 * Adds ability to initialize state
	 *
	 */
	init( /* renderer */ ) {

	}

	/**
	 * Assigns the structs and functions the kernels read. Subclasses call it and then replace the ones
	 * they change:
	 * - "structs.material": the struct each material is written to.
	 * - "structs.surfaceRecord": the struct a surface is evaluated into at a hit.
	 * - "fns.sampleTexel": ( uv, map, lod ) -> vec4f, sampling a material's texture from the atlas.
	 * - "fns.getTextureSize": ( map ) -> vec2f, the size of a material's texture in the atlas.
	 * - "fns.getSurfaceRecord": ( materialIndex, objectColor, vertexData, hit, view, blurRoughness ) -> SurfaceRecord,
	 *   reading the surface from the material at a HitRecord, tinted by the object's instance color. Reading only the
	 *   fields used from "storage.materials" is faster than copying the whole material struct.
	 * - "fns.initSurfaceRecord": ( normal, faceNormal ) -> SurfaceRecord, a white, matte, opaque surface for a camera
	 *   that gives the first surface to fill in.
	 * - "fns.bsdfSample": ( hit, surface, worldView ) -> ScatterRecord, sampling the next direction, with its
	 *   "scatterType" set to SCATTER_DIFFUSE, SCATTER_GLOSSY or SCATTER_TRANSMISSION for the bounce limits.
	 * - "fns.bsdfEvalPdf": ( hit, surface, worldView, worldLight ) -> ScatterRecord, the bsdf value and sampling
	 *   pdf for a given light direction, used by next event estimation.
	 * - "fns.getHitOpacity": ( materialIndex, objectAlpha, indices, attributesOffset, barycoord, side ) -> f32, the
	 *   opacity of a triangle the ray traversal hits, with its vertices read at "attributesOffset": 0 for a face on a
	 *   side the material doesn't render, a side of 0 counting either side, or for a fully transparent or alpha tested
	 *   surface, below 1 for a partially transparent one, and 1 otherwise. Defaults to 1.
	 * - "fns.getHitTransmission": ( materialIndex, indices, attributesOffset, barycoord ) -> f32, the share of rays a
	 *   point on a triangle transmits, which bsdf rays pass through. Defaults to 0.
	 * - "fns.getHitEmission": ( objectIndex, indices, barycoord, side, faceNormal, view ) -> vec3f, the light a point
	 *   on a triangle emits from the side "side" toward "view", read by the emissive
	 *   triangle light sampling. "faceNormal" faces the side. Defaults to none.
	 * - "fns.getMaterialMedium": ( materialIndex ) -> MaterialMedium, the material's volume. Defaults to none.
	 * - "fns.applyDispersion": ( ptr<SurfaceRecord>, wavelength ) -> bool, refracting a dispersive surface at a
	 *   wavelength, returning whether the surface is dispersive. Defaults to false.
	 * - "fns.isAuxSurface": ( surface, scatter ) -> bool, whether the denoiser's guides show the surface rather than
	 *   what it reflects or transmits. Defaults to true.
	 * - "fns.isMatte": ( surface ) -> bool, whether the surface renders transparent to the camera. Defaults to false.
	 * - "fns.getReflectance": ( surface, view ) -> vec3f, the share of the light arriving from all around that the surface
	 *   reflects toward "view", for light caches. Zero for surfaces that can't use one, such as glass.
	 */
	updateFunctions() {

		const { structs, storage, fns, textureAtlas } = this;
		structs.material = materialStruct;
		structs.surfaceRecord = surfaceRecordStruct;

		fns.sampleTexel = textureAtlas.sampleTexel;
		fns.getTextureSize = textureAtlas.getTextureSize;

		fns.getSurfaceRecord = wgslTagFn/* wgsl */`

			fn getSurfaceRecord(
				materialIndex: u32,
				objectColor: vec4f,
				vertexData: ${ contextProxy( 'bvhData.structs.attributes' ) },
				hit: ${ hitRecordStruct },
				view: vec3f,
				blurRoughness: f32,
			) -> ${ structs.surfaceRecord } {

				var surf: ${ structs.surfaceRecord };
				surf.normal = hit.normal;
				surf.color = ${ storage.materials }[ materialIndex ].color * objectColor.rgb;
				surf.opacity = 1.0;
				return surf;

			}

		`;

		fns.initSurfaceRecord = wgslTagFn/* wgsl */`

			fn initSurfaceRecord( normal: vec3f, faceNormal: vec3f ) -> ${ structs.surfaceRecord } {

				var surf: ${ structs.surfaceRecord };
				surf.faceNormal = faceNormal;
				surf.normal = normal;
				surf.color = vec3f( 1.0 );
				surf.opacity = 1.0;
				return surf;

			}

		`;

		fns.bsdfSample = wgslTagFn/* wgsl */`

			fn bsdfSample( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, worldWo: vec3f ) -> ${ scatterRecordStruct } {

				var record: ${ scatterRecordStruct };

				let basis = ${ getBasisFromNormalFunc }( surf.normal );
				let wo = normalize( worldWo * basis );
				let wi = ${ diffuseDirectionFunc }( wo, ${ rand2 }( ${ RNG_INDEX_SCATTER_DIRECTION } ) );
				record.color = surf.color * max( wi.z, 0.0 ) / PI;
				record.pdf = max( wi.z, 0.0 ) / PI;
				record.direction = normalize( basis * wi );
				record.scatterType = ${ SCATTER_DIFFUSE }u;

				return record;

			}

		`;

		fns.bsdfEvalPdf = wgslTagFn/* wgsl */`

			fn bsdfEvalPdf( hit: ${ hitRecordStruct }, surf: ${ structs.surfaceRecord }, worldWo: vec3f, worldWi: vec3f ) -> ${ scatterRecordStruct } {

				var record: ${ scatterRecordStruct };
				record.direction = worldWi;

				let cosine = max( dot( surf.normal, worldWi ), 0.0 );
				record.color = surf.color * cosine / PI;
				record.pdf = cosine / PI;

				return record;

			}

		`;

		// every surface is opaque and hit from either side by default
		// TODO: the hit is given as triangle indices and barycentric coordinates, which lines, points and custom
		// primitives like SDFs don't have. Pass a generic hit instead, the primitive index and a coordinate the
		// primitive type defines, and fetch the interpolated attributes from the bvh data only when the material
		// needs them, so opaque materials don't pay for building them in the traversal
		fns.getHitOpacity = wgslTagFn/* wgsl */`

			fn getHitOpacity( materialIndex: u32, objectAlpha: f32, indices: vec3u, attributesOffset: u32, barycoord: vec3f, side: f32 ) -> f32 {

				return 1.0;

			}

		`;

		// nothing transmits by default
		fns.getHitTransmission = wgslTagFn/* wgsl */`

			fn getHitTransmission( materialIndex: u32, indices: vec3u, attributesOffset: u32, barycoord: vec3f ) -> f32 {

				return 0.0;

			}

		`;

		// nothing emits by default
		fns.getHitEmission = wgslTagFn/* wgsl */`

			fn getHitEmission( objectIndex: u32, indices: vec3u, barycoord: vec3f, side: f32, faceNormal: vec3f, view: vec3f ) -> vec3f {

				return vec3f( 0.0 );

			}

		`;

		fns.getMaterialMedium = wgslTagFn/* wgsl */`

			fn getMaterialMedium( materialIndex: u32 ) -> ${ materialMediumStruct } {

				var medium: ${ materialMediumStruct };
				return medium;

			}

		`;

		fns.applyDispersion = wgslTagFn/* wgsl */`

			fn applyDispersion( surf: ptr<function, ${ structs.surfaceRecord }>, wavelength: f32 ) -> bool {

				return false;

			}

		`;

		fns.isAuxSurface = wgslTagFn/* wgsl */`

			fn isAuxSurface( surf: ${ structs.surfaceRecord }, scatterRec: ${ scatterRecordStruct } ) -> bool {

				return true;

			}

		`;

		fns.isMatte = wgslTagFn/* wgsl */`

			fn isMatte( surf: ${ structs.surfaceRecord } ) -> bool {

				return false;

			}

		`;

		fns.getReflectance = wgslTagFn/* wgsl */`

			fn getReflectance( surf: ${ structs.surfaceRecord }, view: vec3f ) -> vec3f {

				return surf.color;

			}

		`;

	}

	/**
	 * Detects the optional features the materials use, like "FOG", so the kernels only compile in the code
	 * for those. Called by "updateMaterials". Returns whether the set changed, so the kernels need rebuilding.
	 *
	 * @returns {boolean}
	 */
	updateFeatures() {

		const { features } = this;
		const before = features.getUsedFeatures().sort().join();
		features.reset();
		this.materials.forEach( material => this.detectFeatures( material, features ) );

		if ( this.materialGraphs && this.materialGraphs.graphs.length > 0 ) {

			features.setUsed( 'MATERIAL_GRAPHS' );

		}

		return features.getUsedFeatures().sort().join() !== before;

	}

	/**
	 * Marks the features a material uses with "features.setUsed". The base model supports none. Paths only track the
	 * medium they're in with "TRANSMISSION", "FOG" or "SUBSURFACE".
	 */
	detectFeatures( /* material, features */ ) {

	}

	/**
	 * Returns the luminance a material emits per unit area, which the emissive triangle light sampling weighs the
	 * triangles by. It only needs to estimate what "fns.getHitEmission" returns, and anything above zero is sampled.
	 * The base model emits nothing.
	 *
	 * @returns {number}
	 */
	getEmissiveLuminance( /* material */ ) {

		return 0;

	}

	/**
	 * Packs the materials' textures, and the textures their graphs sampled when the kernels built, into the atlas
	 * "fns.sampleTexel" reads. The atlas only repacks when the set of textures changed. Called by "updateMaterials" and
	 * after the kernels build.
	 *
	 * @param {WebGPURenderer} renderer
	 */
	updateTextures( renderer ) {

		const { materialGraphs } = this;
		if ( materialGraphs ) {

			materialGraphs.descriptorUniforms.forEach( ( descriptorUniform, texture ) => {

				this.addTexture( texture );
				descriptorUniform.value = this.getAtlasDescriptor( texture );

			} );

		}

		this.textureAtlas.setTextures( renderer, this.textures );

	}

	/**
	 * Returns the "*Map" descriptor of a material's texture, or -1 without one, adding the texture to
	 * "textures" by its shareable source. For use in "writeMaterialsBuffer".
	 */
	getTextureDescriptor( material, key ) {

		if ( key in material && material[ key ] ) {

			this.addTexture( material[ key ] );
			return this.getAtlasDescriptor( material[ key ] );

		} else {

			return - 1;

		}

	}

	/**
	 * Adds a texture to "textures" by its shareable source, if it isn't there yet.
	 */
	addTexture( texture ) {

		const { textures, texturesMap, textureAtlas } = this;
		const key = getTextureKey( texture );

		if ( ! texturesMap.has( key ) ) {

			// the texture's number in its atlas, like "sRGB texture 1"
			const atlas = textureAtlas.getAtlas( texture );
			const atlasTextures = textures.filter( t => textureAtlas.getAtlas( t ) === atlas );
			texturesMap.set( key, atlasTextures.length );
			textures.push( texture );

		}

	}

	/**
	 * Returns the descriptor "fns.sampleTexel" samples a texture in "textures" with.
	 */
	getAtlasDescriptor( texture ) {

		const idx = this.texturesMap.get( getTextureKey( texture ) );	// 22 bits
		const channel = texture.channel & 7;							// 3 bits
		const wrapS = encodeTextureWrap( texture.wrapS );				// 2 bits
		const wrapT = encodeTextureWrap( texture.wrapT );				// 2 bits
		const nearest = texture.magFilter === NearestFilter ? 1 : 0;	// 1 bit
		const srgb = texture.colorSpace === SRGBColorSpace ? 1 : 0;	// 1 bit
		return ( srgb << 30 ) | ( nearest << 29 ) | ( wrapT << 27 ) | ( wrapS << 25 ) | ( channel << 22 ) | ( idx & 0x3fffff );

	}

	/**
	 * Returns whether the material is a volume the camera can be inside of. Defaults to false.
	 */
	isVolumeMaterial( /* material */ ) {

		return false;

	}

	/**
	 * Writes the uv transform of a material's texture as a padded mat3, returning the floats written. For
	 * use in "writeMaterialsBuffer".
	 */
	writeTextureMatrixToArray( material, textureKey, array, offset ) {

		const texture = material[ textureKey ] && material[ textureKey ].isTexture ? material[ textureKey ] : null;

		// check if texture exists
		if ( texture ) {

			if ( texture.matrixAutoUpdate ) {

				texture.updateMatrix();

			}

			const elements = texture.matrix.elements;

			// Both wgsl struct and elements should be in column-major format
			for ( let i = 0; i < 3; i ++ ) {

				array[ offset + 4 * i + 0 ] = elements[ 3 * i + 0 ];
				array[ offset + 4 * i + 1 ] = elements[ 3 * i + 1 ];
				array[ offset + 4 * i + 2 ] = elements[ 3 * i + 2 ];
				array[ offset + 4 * i + 3 ] = 0; // padding float

			}

		}

		return 12;

	}

	/**
	 *
	 * Must write the given materials to an array in the material struct layout, returning
	 * { materialData }. The "*Map" fields index the textures added with "getTextureDescriptor"
	 *
	 */
	writeMaterialsBuffer( materials ) {

		// NOTE: make the minimum material buffer length 2 in order to avoid TSL converting it to a scalar
		// TODO: remove this when fixed in three
		const length = this.structs.material.proxyNode.getLength();
		const floatArray = new Float32Array( Math.max( materials.length, 2 ) * length );
		for ( let i = 0, l = materials.length; i < l; i ++ ) {

			// materials without a color, like NodeMaterial or ShaderMaterial, default to white
			const m = materials[ i ];
			const index = i * length;
			floatArray[ index + 0 ] = 'color' in m ? m.color.r : 1.0;
			floatArray[ index + 1 ] = 'color' in m ? m.color.g : 1.0;
			floatArray[ index + 2 ] = 'color' in m ? m.color.b : 1.0;

		}

		return { materialData: new Int32Array( floatArray.buffer ) };

	}

	// collects and writes the materials under "root", their features and their textures. Returns true if the kernels need
	// rebuilding
	updateMaterials( root, renderer ) {

		const { materials, materialsMap, textures, texturesMap, structs } = this;
		materialsMap.clear();
		materials.length = 0;

		// collected again by "getTextureDescriptor" as the materials are written
		texturesMap.clear();
		textures.length = 0;
		root.traverse( o => {

			if ( o.material ) {

				if ( Array.isArray( o.material ) ) {

					o.material.forEach( m => m && add( m ) );

				} else {

					add( o.material );

				}

			}

		} );

		// kept in traversal order rather than sorted by the random uuid, so a scene builds the same kernels on every load and
		// hits the driver's shader cache
		// TODO: sort the materials by their graphs' structure, so any order or set of objects builds the same kernels
		materials.forEach( ( m, i ) => {

			materialsMap.set( m, i );

		} );

		// the storage is created once so the kernels keep referencing it as it grows
		if ( this.storage.materials.proxyNode === null ) {

			const materialStruct = structs.material.proxyNode;
			const attr = new StorageBufferAttribute( new Uint8Array(), materialStruct.getLength() );
			this.storage.materials = storage( attr, materialStruct ).toReadOnly().setName( 'bvh_materials' );

		}

		// collected first so the materials are written with their graph indices
		const { materialGraphs } = this;
		const graphsChanged = materialGraphs ? materialGraphs.update( materials, this.materialGraphOutputs ) : false;

		const { materialData } = this.writeMaterialsBuffer( materials );
		const materialStruct = structs.material.proxyNode;
		const materialsStorage = this.storage.materials.proxyNode;
		const count = materialData.length / materialStruct.getLength();
		if ( materialsStorage.value.count < count ) {

			materialsStorage.value.dispose();
			materialsStorage.value = new StorageBufferAttribute( materialData, materialStruct.getLength() );

		}

		materialsStorage.value.array.set( materialData );
		materialsStorage.value.needsUpdate = true;

		// the features and material graphs are compiled into the kernels
		const featuresChanged = this.updateFeatures();
		this.updateTextures( renderer );
		return graphsChanged || featuresChanged;

		function add( mat ) {

			if ( ! materialsMap.has( mat ) ) {

				materials.push( mat );
				materialsMap.set( mat, - 1 );

			}

		}

	}

	getMaterialIndex( material ) {

		const { materialsMap } = this;
		return materialsMap.has( material ) ? materialsMap.get( material ) : - 1;

	}

	dispose() {

		this.storage.materials.proxyNode?.value.dispose();
		this.storage.materials = null;
		this.textureAtlas.dispose();
		this.initialized = false;

	}

}
