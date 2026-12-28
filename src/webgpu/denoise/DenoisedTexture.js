import { ExternalTexture } from 'three/webgpu';

const WORKGROUP_SIZE = 8;

// how to read a pixel of each format "oidn-webgpu" writes
const PIXEL_FORMATS = {
	float32: {
		type: 'vec4f',
		unpack: 'pixel',
	},
	float16: {
		type: 'vec2u',
		unpack: 'vec4f( unpack2x16float( pixel.x ), unpack2x16float( pixel.y ) )',
	},
};

// The denoised image as a texture three.js can sample, since "oidn-webgpu" writes to a buffer.
// TODO: use a texture for the output once OIDN 2 can write one, as OIDN 3 can
export class DenoisedTexture {

	constructor() {

		// null until the first write
		this.texture = null;

		this._gpuTexture = null;
		this._fadeBuffer = null;
		this._pipelines = {};

	}

	// Blends from the noisy color texture at a fade of 0 to the denoised output at 1
	write( device, color, output, fade ) {

		// OIDN 2 only writes floats and doesn't name a format
		const { data, width, height, format = 'float32' } = output;

		this._setSize( device, width, height );
		this._setFade( device, fade );

		const pipeline = this._getPipeline( device, format );
		const bindGroup = device.createBindGroup( {
			layout: pipeline.getBindGroupLayout( 0 ),
			entries: [
				{ binding: 0, resource: color.createView() },
				{ binding: 1, resource: { buffer: data } },
				{ binding: 2, resource: { buffer: this._fadeBuffer } },
				{ binding: 3, resource: this._gpuTexture.createView() },
			],
		} );

		const encoder = device.createCommandEncoder();
		const pass = encoder.beginComputePass();
		pass.setPipeline( pipeline );
		pass.setBindGroup( 0, bindGroup );
		pass.dispatchWorkgroups( Math.ceil( width / WORKGROUP_SIZE ), Math.ceil( height / WORKGROUP_SIZE ) );
		pass.end();
		device.queue.submit( [ encoder.finish() ] );

	}

	// drops the image but keeps the pipelines
	clear() {

		this.texture?.dispose();
		this.texture = null;

		this._gpuTexture?.destroy();
		this._gpuTexture = null;

	}

	dispose() {

		this.clear();

		this._fadeBuffer?.destroy();
		this._fadeBuffer = null;
		this._pipelines = {};

	}

	_setSize( device, width, height ) {

		if ( this._gpuTexture?.width === width && this._gpuTexture?.height === height ) {

			return;

		}

		this.clear();

		this._gpuTexture = device.createTexture( {
			size: [ width, height ],
			format: 'rgba16float',
			usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
		} );

		// an ExternalTexture has no image, so without one its size reads as zero
		this.texture = new ExternalTexture( this._gpuTexture );
		this.texture.image = { width, height };

	}

	_setFade( device, fade ) {

		if ( ! this._fadeBuffer ) {

			this._fadeBuffer = device.createBuffer( {
				size: 4,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
			} );

		}

		device.queue.writeBuffer( this._fadeBuffer, 0, new Float32Array( [ fade ] ) );

	}

	_getPipeline( device, format ) {

		if ( ! this._pipelines[ format ] ) {

			this._pipelines[ format ] = createPipeline( device, format );

		}

		return this._pipelines[ format ];

	}

}

function createPipeline( device, format ) {

	const { type, unpack } = PIXEL_FORMATS[ format ];
	const code = /* wgsl */`
		@group( 0 ) @binding( 0 ) var color : texture_2d<f32>;
		@group( 0 ) @binding( 1 ) var<storage, read> output : array<${ type }>;
		@group( 0 ) @binding( 2 ) var<uniform> fade : f32;
		@group( 0 ) @binding( 3 ) var result : texture_storage_2d<rgba16float, write>;

		@compute @workgroup_size( ${ WORKGROUP_SIZE }, ${ WORKGROUP_SIZE } )
		fn main( @builtin( global_invocation_id ) id : vec3u ) {

			let size = textureDimensions( result );
			if ( id.x >= size.x || id.y >= size.y ) {

				return;

			}

			let pixel = output[ id.y * size.x + id.x ];
			let denoised = ${ unpack };
			let noisy = textureLoad( color, id.xy, 0 );
			textureStore( result, id.xy, mix( noisy, denoised, fade ) );

		}
	`;

	return device.createComputePipeline( {
		layout: 'auto',
		compute: { module: device.createShaderModule( { code } ), entryPoint: 'main' },
	} );

}
