import { StorageBufferAttribute } from 'three/webgpu';

// A storage buffer that's only read and written on the GPU. three.js needs an array to create the GPU buffer from but not
// afterward, so it's held weakly for garbage collection to free. If it's needed again it's recreated, filled with zeros
export class GPUOnlyStorageBufferAttribute extends StorageBufferAttribute {

	get array() {

		let array = this._arrayRef.deref();
		if ( ! array ) {

			array = new this._arrayType( this._arrayLength );
			this.array = array;

		}

		return array;

	}

	set array( array ) {

		this._arrayRef = new WeakRef( array );
		this._arrayType = array.constructor;
		this._arrayLength = array.length;

	}

}
