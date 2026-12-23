import { StorageBufferAttribute } from 'three/webgpu';

// Stands in for a typed array so three.js creates the GPU buffer at the right size with no CPU memory behind it. It's
// frozen, so writing to it throws
class ArrayProxy {

	constructor( length ) {

		this.length = length;
		this.byteLength = length * 4;

		// three.js uploads "length * BYTES_PER_ELEMENT" bytes, so zero skips it. WebGPU buffers start out as zeros
		this.BYTES_PER_ELEMENT = 0;

		Object.freeze( this );

	}

}

// A storage buffer of 32 bit values that's only read and written on the GPU
export class GPUStorageBufferAttribute extends StorageBufferAttribute {

	constructor( count, itemSize ) {

		super( count, itemSize, ArrayProxy );

	}

}
