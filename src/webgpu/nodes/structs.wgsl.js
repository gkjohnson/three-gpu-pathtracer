import { wgsl } from 'three/tsl';
import { StructTypeNode } from 'three/webgpu';

// TODO: Move to node-based constants that are embedded with wgslTagFn
export const constants = wgsl( /* wgsl */ `

	const PI: f32 = 3.141592653589793;
	const EPSILON: f32 = 1e-5;
	const ONE_MINUS_EPSILON: f32 = 0.99999994; // the largest f32 below 1
	const MIN_ROUGHNESS: f32 = 1e-3;
	const MIN_INCIDENT_COS: f32 = 1e-3;

` );

// the kinds of scatter a ScatterRecord's "scatterType" holds, each with its own bounce limit
export const SCATTER_DIFFUSE = 0;
export const SCATTER_GLOSSY = 1;
export const SCATTER_TRANSMISSION = 2;

export const scatterRecordStruct = new StructTypeNode( {
	color: 'vec3f',
	direction: 'vec3f',
	pdf: 'float',
	scatterType: 'uint',
}, 'ScatterRecord' );

// a material's volume, from the shading model's "getMaterialMedium": whether it's a fog volume or a closed volume
// a refracted path enters, and its coefficients, zero extinction for none
export const materialMediumStruct = new StructTypeNode( {
	extinction: 'vec3f',
	fogVolume: 'bool',
	multiscatterColor: 'vec3f',
	scatterStrength: 'float',
	scatterAnisotropy: 'float',
	volume: 'bool',
}, 'MaterialMedium' );

export const transmissionFresnelStruct = new StructTypeNode( {
	reflectance: 'vec3f',
	transmittance: 'vec3f',
	reflectProbability: 'float',
}, 'TransmissionFresnel' );

// NOTE: all "*Map" fields are bit-packed integers of texture index & settings:
// bits 0-21: texture index
// bits 22-24: uv channel
// bits 25-26: wrapS setting
// bits 27-28: wrapT setting
// bit 29: filter setting
// bit 30: sRGB encoded
// bit 31: unused
export const materialStruct = new StructTypeNode( {
	// offset 0
	color: 'vec3',
	map: 'int',

	// offset 4 floats
	metalness: 'float',
	metalnessMap: 'int',

	roughness: 'float',
	roughnessMap: 'int',

	// offset 8 floats
	ior: 'float',
	transmission: 'float',
	transmissionMap: 'int',

	emissiveIntensity: 'float',
	// offset 12 floats
	emissive: 'vec3',
	emissiveMap: 'int',

	// offset 16 floats
	normalMap: 'int',
	normalScale: 'vec2',

	// offset 20 floats
	clearcoat: 'float',
	clearcoatMap: 'int',
	clearcoatNormalMap: 'int',
	// offset 24 floats
	clearcoatNormalScale: 'vec2',
	clearcoatRoughness: 'float',
	clearcoatRoughnessMap: 'int',

	// offset 28 floats
	iridescenceMap: 'int',
	iridescenceThicknessMap: 'int',
	iridescence: 'float',
	iridescenceIor: 'float',
	// offset 32 floats
	iridescenceThicknessMinimum: 'float',
	iridescenceThicknessMaximum: 'float',
	diffuseRoughness: 'float',
	dispersion: 'float',

	// offset 36 floats
	specularColor: 'vec3',
	specularColorMap: 'int',

	// offset 40 floats
	specularIntensity: 'float',
	specularIntensityMap: 'int',
	thinWall: 'int', // actually a boolean

	// offset 44 floats
	attenuationColor: 'vec3',
	attenuationDistance: 'float',

	// offset 48 floats
	alphaMap: 'int',
	opacity: 'float',
	alphaTest: 'float',
	side: 'float',

	// offset 52 floats
	matte: 'int', // actually a boolean
	sheen: 'float',
	// offset 56 floats
	sheenColor: 'vec3',
	sheenColorMap: 'int',
	// offset 60 floats
	sheenRoughness: 'float',
	sheenRoughnessMap: 'int',

	// All those are booleans
	vertexColors: 'int',
	flatShading: 'int',
	// offset 64 floats
	transparent: 'int',
	fogVolume: 'int',
	// offset 66 floats
	anisotropy: 'float',
	anisotropyRotation: 'float',
	// offset 68 floats
	anisotropyMap: 'int',
	bumpMap: 'int',
	bumpScale: 'float',

	// offset 72 floats
	mapTransform: 'mat3',
	// offset 84 floats
	metalnessMapTransform: 'mat3',
	// offset 96 floats
	roughnessMapTransform: 'mat3',
	// offset 108 floats
	transmissionMapTransform: 'mat3',
	// offset 120 floats
	emissiveMapTransform: 'mat3',
	// offset 132 floats
	normalMapTransform: 'mat3',
	// offset 144 floats
	clearcoatMapTransform: 'mat3',
	// offset 156 floats
	clearcoatNormalMapTransform: 'mat3',
	// offset 168 floats
	clearcoatRoughnessMapTransform: 'mat3',
	// offset 180 floats
	sheenColorMapTransform: 'mat3',
	// offset 192 floats
	sheenRoughnessMapTransform: 'mat3',
	// offset 204 floats
	iridescenceMapTransform: 'mat3',
	// offset 216 floats
	iridescenceThicknessMapTransform: 'mat3',
	// offset 228 floats
	specularColorMapTransform: 'mat3',
	// offset 240 floats
	specularIntensityMapTransform: 'mat3',
	// offset 252 floats
	alphaMapTransform: 'mat3',

	// offset 264 floats
	anisotropyMapTransform: 'mat3',
	// offset 276 floats
	bumpMapTransform: 'mat3',

	// offset 288 floats
	// the scattering of "KHR_materials_scatter": in a volume, or through a thin walled surface
	multiscatterColor: 'vec3',
	scatterStrength: 'float',
	scatterAnisotropy: 'float',

	// offset 293 floats
	// -1 without material graphs
	graphIndex: 'int',

	// offset 294 floats
	// the scatter strength's texture, read from its alpha channel, and the multiscatter color's
	scatterStrengthMap: 'int',
	multiscatterColorMap: 'int',
	// offset 296 floats
	scatterStrengthMapTransform: 'mat3',
	// offset 308 floats
	multiscatterColorMapTransform: 'mat3',

	// offset 320 floats
	// the retroreflectivity's texture is read from its red channel
	retroreflectivity: 'float',
	retroreflectivityMap: 'int',
	// offset 324 floats
	retroreflectivityMapTransform: 'mat3',
	// total size = 336
}, 'Material' );

// A ray's surface hit. "normal" is the face normal on the hit side, "side" is -1 for back face hits and
// objectIndex < 0 encodes a miss
export const hitRecordStruct = new StructTypeNode( {
	barycoord: 'vec3f',
	objectIndex: 'int',

	normal: 'vec3f',
	side: 'float',

	indices: 'vec3u',
	dist: 'float',

	// the bounce the surface was hit at
	bounce: 'uint',
}, 'HitRecord' );

// the surfaces a path stores the light it finds at in the light cache, from the camera on
export const MAX_CACHE_SURFACES = 2;

// the smallest share of the light found past a surface that can reach the camera and still be stored
export const MIN_CACHE_WEIGHT = 1e-4;

// A surface that a path stores light at once it finishes. The light the path finds past the surface is what's added to its
// color after "colorBefore", and dividing it by "weight" gives the light that arrived at the surface
export const lightCacheRecordStruct = new StructTypeNode( {

	// the share of the light arriving at the surface that reaches the camera
	weight: 'vec3f',

	// where the light goes in the cache
	cell: 'uint',

	// the path's color before the surface's reflected light is added
	colorBefore: 'vec3f',

	// the number of surfaces recorded, only used by the wavefront, on the path's first record
	surfaceCount: 'uint',

}, 'LightCacheRecord' );

// A cell of "SpatialLightCache". The samples added since its last update are summed as integers, with their light
// limited so the sums fit in 32 bits
export const LIGHT_CELL_SCALE = 4096;
export const LIGHT_CELL_MAX_LIGHT = 1023;
export const LIGHT_CELL_MAX_SAMPLES = 1024;
export const lightCellStruct = new StructTypeNode( {
	light: 'vec3f',

	// the number of samples averaged into "light"
	history: 'float',

	// identifies the cell's place in the world, or 0 if it's empty
	key: { type: 'uint', atomic: true },

	// the updates since the last sample
	age: 'uint',

	samples: { type: 'uint', atomic: true },
	red: { type: 'uint', atomic: true },
	green: { type: 'uint', atomic: true },
	blue: { type: 'uint', atomic: true },
}, 'LightCell' );

export const surfaceRecordStruct = new StructTypeNode( {
	// surface type
	volumeParticle: 'bool',

	// geometry
	faceNormal: 'vec3f',
	frontFace: 'bool',
	normal: 'vec3f',
	normalBasis: 'mat3x3f',
	normalInvBasis: 'mat3x3f',

	// cached properties
	eta: 'f32',
	f0: 'f32',

	// material
	roughness: 'f32',
	diffuseRoughness: 'f32',
	metalness: 'f32',
	anisotropy: 'f32',
	anisotropyVector: 'vec2f',
	color: 'vec3f',
	emission: 'vec3f',
	opacity: 'f32',
	matte: 'bool',

	// transmission
	ior: 'f32',
	transmission: 'f32',
	thinWall: 'bool',
	dispersion: 'f32',

	// clearcoat
	clearcoatNormal: 'vec3f',
	clearcoatBasis: 'mat3x3f',
	clearcoatInvBasis: 'mat3x3f',
	clearcoat: 'f32',
	clearcoatRoughness: 'f32',

	// sheen
	sheen: 'f32',
	sheenColor: 'vec3f',
	sheenRoughness: 'f32',

	// iridescence
	iridescence: 'f32',
	iridescenceIor: 'f32',
	iridescenceThickness: 'f32',

	// specular
	specularColor: 'vec3f',
	specularIntensity: 'f32',
	isRetroreflective: 'bool',

	// thin walled scattering: its share of the dielectric base, the share of that scattered forward, and its color
	scatter: 'f32',
	scatterForward: 'f32',
	scatterColor: 'vec3f',
}, 'SurfaceRecord' );

// Result of importance-sampling the environment map: a world-space direction,
// its radiance, and the pdf (in solid-angle measure) of having sampled it.
export const environmentSampleStruct = new StructTypeNode( {
	color: 'vec3f',
	direction: 'vec3f',
	pdf: 'float',
}, 'EnvironmentSample' );

// A single scene light unpacked from the lights data texture.
export const lightStruct = new StructTypeNode( {
	position: 'vec3f',
	lightType: 'int',
	color: 'vec3f',
	intensity: 'float',
	u: 'vec3f',
	visibleToCameraRays: 'int',
	v: 'vec3f',
	area: 'float',
	radius: 'float',
	decay: 'float',
	distance: 'float',
	coneCos: 'float',
	penumbraCos: 'float',
	iesProfile: 'int',
}, 'Light' );

// Result of sampling (or intersecting) a light: a world-space direction toward the light,
// the distance to it, its emitted radiance, and the pdf (solid-angle measure) of the sample.
export const lightRecordStruct = new StructTypeNode( {
	dist: 'float',
	direction: 'vec3f',
	pdf: 'float',
	emission: 'vec3f',
	lightType: 'int',
}, 'LightRecord' );

// A light tree node. Leaves have an emissive triangle instead of children
export const lightTreeNodeStruct = new StructTypeNode( {
	boundsMin: 'vec3f',
	power: 'float',
	boundsMax: 'vec3f',
	isLeaf: 'bool',
	firstChildIndex: 'uint',
	secondChildIndex: 'uint',
	emissiveTriangleIndex: 'uint',
}, 'LightTreeNode' );

// An emissive triangle and its leaf in the light tree
export const emissiveTriangleStruct = new StructTypeNode( {
	// the BVHComputeData object record and the triangle in that object's geometry
	objectIndex: 'uint',
	triangleIndex: 'uint',
	leafNodeIndex: 'uint',
	area: 'float',
}, 'EmissiveTriangle' );

export const lobeWeightsStruct = new StructTypeNode( {
	diffuse: 'float',
	specular: 'float',
	transmission: 'float',
	scatter: 'float',
	clearcoat: 'float',
}, 'LobeWeights' );

export const bxdfContextStruct = new StructTypeNode( {

	V: 'vec3f', // view dir
	L: 'vec3f', // light dir
	H: 'vec3f', // half dir

	// the half dir of the specular and glass reflections, which differs when they're retroreflective
	specularH: 'vec3f',
	VdotH: 'float',

}, 'BxDFContext' );
