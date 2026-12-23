// Stands in for the array of a storage buffer that's only used on the GPU, so three.js creates the buffer at the right size
// with no CPU memory behind it. It's frozen, so writing to it throws
export class ArrayProxy {

	constructor( length ) {

		this.length = length;
		this.byteLength = length * 4;

		// three.js uploads "length * BYTES_PER_ELEMENT" bytes, so zero skips it. WebGPU buffers start out as zeros
		this.BYTES_PER_ELEMENT = 0;

		Object.freeze( this );

	}

}
