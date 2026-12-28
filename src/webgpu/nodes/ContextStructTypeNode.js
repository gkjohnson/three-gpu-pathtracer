import { StructTypeNode } from 'three/webgpu';
import { DependentStructTypeNode } from './DependentStructTypeNode.js';

// A struct whose members are returned by "getMembers( context )", so a buffer only holds what the scene needs. It runs
// with the context of each kernel being built. Members can be structs, by name, if they're in "dependencies".
export class ContextStructTypeNode extends DependentStructTypeNode {

	constructor( getMembers, name, dependencies = [] ) {

		super( {}, name, dependencies );
		this.getMembers = getMembers;

	}

	// sets the members for the kernel being built
	_updateLayout( builder ) {

		const members = this.getMembers( builder.getContext() );
		this.membersLayout = new StructTypeNode( members ).membersLayout;

	}

	setup( builder ) {

		this._updateLayout( builder );
		super.setup( builder );

	}

	generateNodeType( builder ) {

		this._updateLayout( builder );
		return super.generateNodeType( builder );

	}

	// The struct's length in 4 byte elements, like "StructTypeNode.getLength"
	getLength( context ) {

		// three.js can't size struct members, so they're sized as the vec4s they fill
		const members = {};
		for ( const [ name, type ] of Object.entries( this.getMembers( context ) ) ) {

			const dependency = this.dependencies.find( d => d.name === type );
			if ( dependency ) {

				for ( let i = 0, l = dependency.getLength() / 4; i < l; i ++ ) {

					members[ `${ name }${ i }` ] = 'vec4f';

				}

			} else {

				members[ name ] = type;

			}

		}

		return new StructTypeNode( members ).getLength();

	}

}
