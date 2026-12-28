import { DataTexture, RedFormat } from 'three/webgpu';
import { texture, vec4 } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { rand4, rngInit, rngNextBounce } from './sobol.wgsl.js';

// Based in part on the "stratified" random sample implement from the WebGLPathTracer which
// is in turn based on "hoverinc/ray-tracing-renderer" sampling strategy.
// This random sampling strategy uses the exact sample stratified sobol sequence for every
// pixel on screen, with a fractional blue-noise offset applied. This means that pixels
// along the blue noise stride sample the same directions leading to a blue noise pattern
// emerging in screen space.
//
// References
// - "Blue-Noise Dithered Sampling", Georgiev & Fajardo, SIGGRAPH 2016 Talks
//   https://www.arnoldrenderer.com/research/dither_abstract.pdf
// - Blue noise discussion:
//   https://developer.nvidia.com/blog/rendering-in-real-time-with-spatiotemporal-blue-noise-textures-part-2/

// a tileable blue noise image with 8 bits per pixel, generated with the "void and cluster" method
const BN_SIZE = 32;
const BN_DATA = `
	QJ0WzKoH6lCF+LaBEZpKuSTqdwXzPyNvAbh/yfY2w3Vavn0x9Xg73CamQVXWLP8OYKbXZZGv5cJJZjwfkWsQ79UC5WVHup4TyGIM57uPa9GLNBnEKl
	MVh/qYrelOuCmnjk6wmA/TVotz8Jl4NRWrPuW4WPyD26hfLBLYcgXNfjoZcijtgyP8NLRFHs5f7IFUAHeXQQlzOdG2fVgxn/9d2/G30EJdqG7MAOCD
	qkfAIsvxJ9mlveyZDvRDxeGKH0WYZzKICsPeGUyhWSr7B5xmja5LahpcJkpvkCGpC2WyyAepV/qddi2U8nnDkmzWMfUSO33D94Lftc5e6YFJ8jV74S
	TLGkbnWbk6D+saQLN8UN2T6QUylT8Iohg2vXDQF5FIeJRpwKYGidJop1Pjlw2+bSCzV6TUY3r9Ud2XJKNdtffUDeE5KHH+SiSCui1j00KizjlzxhXm
	LcCHaQz3PeQAO6FNs37qxBeW4MoD+YYb8F8K+4koUJGsRh3VsVaNdL9jK/QcV5s+YbI0XHdJoLcrgJtK3LHvcQHznDF8zCjaGoXKcZO9A8+K7g6i5j
	faalLjwR1kDDvRWcVl6EQGpk3rrwhB3y7zbiBSf7wikhTJBqwwdsuaeqUnghaPu/xmmDdb+Z1ihEyl3cRC92K1gP6XQ/OMRucY/0ux4VUhd7QWz3yt
	HtYSuDkLm3AY1D1XJ3VhFtQlsFyO1ToKmdgwR+6QKuJzwVb4i2DsL4ypAuTHs+ikVLxuNAa+de1owYTeAmlNDD+PLW/ZJq7QUOt5n0gRNX8D+YXioF
	8ip0AQqVnInrqA8qrNAZ5HewnCN2ciittswpZCHcdN9YfNU/Yrdhz+L8JgHE/mthv9W4YT9tKuWuwp02eueA842xh+xZToRIlTFN6ZejOIaL2V4rRG
	fgc9nw9R8TDYlrdqnTJkC7RtzqA8biX6x1XrLD4dWJwpxvp2u4qkE1rtSAH8reM91ykE8ITXq0UVogjPq3LK72yMTh/cOG/LjCF9x08ghlqkj2SyUR
	HAXpTdbEiB4AA4rxHPll0C/0Sx5DaT1nC5EvlJ3yz4jjXueyW39BeTUsFg6S+q5oS/JmkQqGIL8DPIeR68dMmjag3KQI1eMqj+IJuCRXIXT5562lX1
	v0ShjVToPJwKQyPYVKfnBcbaZns/zQn4u9Mz8QjJkBuDKt5oBKyG11y5gPSLL3VRmiO1DuStZ1IljrJhPqwuTOV0th/RMGsb6mMEOr4TsPt/Q+1Oki
	6H2aNtFOKJa/ujxg1P/ZK/8kuV0qtw41vVNhnQoHHFHO88BPZWxCHZEFs3iKVhQXkJsC4e/UyQJ22VvGQDM+Ber3TMhTifS7p8mtLuK9wUoVjfiA==
`;

// construct nodes
const blueNoiseData = Uint8Array.from( atob( BN_DATA ), c => c.charCodeAt( 0 ) );
const blueNoiseTex = new DataTexture( blueNoiseData, BN_SIZE, BN_SIZE, RedFormat );
blueNoiseTex.needsUpdate = true;

const blueNoiseTexNode = texture( blueNoiseTex );
const pixelSeed = vec4( 0 ).toVar( 'blueDitherSeed' );

// When dithering, the sobol sampler is seeded with a constant pixel so every pixel
// uses the same sequence, which is modified with the per-pixel blue noise sample.
const blueDitherInitFunc = wgslTagFn/* wgsl */`
	fn blueDitherInitialize( globalSeed: u32, pixel: vec2u, pathIndex: u32, bounceIndex: u32 ) -> void {

		let coord = vec2i( pixel % vec2u( ${ BN_SIZE }u ) );
		${ pixelSeed } = textureLoad( ${ blueNoiseTexNode }, coord, 0 );
		${ rngInit }( globalSeed, vec2u( 0 ), pathIndex, bounceIndex );

	}
`;

const blueDitherNextBounceFunc = wgslTagFn/* wgsl */`
	fn blueDitherNextBounce() -> void {

		${ rngNextBounce }();

	}
`;

// The per-pixel scalar is rotated by the golden ratio per dimension. Apply a per-dimension
// offset to reduce the corelation of the sequence.
const blueDitherRand4Func = wgslTagFn/* wgsl */`
	fn blueDitherRand4( effect: u32 ) -> vec4f {

		// Get the scrambled sobol stratified sample
		let stratifiedSample = ${ rand4 }( effect );

		// offset it by the blue noise seed and dimension rotation
		return fract( stratifiedSample + ${ pixelSeed }.r );

	}
`;

const blueDitherRand3Func = wgslTagFn/* wgsl */`
	fn blueDitherRand3( effect: u32 ) -> vec3f {

		return ${ blueDitherRand4Func }( effect ).xyz;

	}
`;

const blueDitherRand2Func = wgslTagFn/* wgsl */`
	fn blueDitherRand2( effect: u32 ) -> vec2f {

		return ${ blueDitherRand4Func }( effect ).xy;

	}
`;

const blueDitherRand1Func = wgslTagFn/* wgsl */`
	fn blueDitherRand1( effect: u32 ) -> f32 {

		return ${ blueDitherRand4Func }( effect ).x;

	}
`;

export {
	blueDitherNextBounceFunc as rngNextBounce,
	blueDitherInitFunc as rngInit,
	blueDitherRand1Func as rand1,
	blueDitherRand2Func as rand2,
	blueDitherRand3Func as rand3,
	blueDitherRand4Func as rand4,
};
