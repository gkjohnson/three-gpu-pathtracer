import { StructTypeNode } from 'three/webgpu';
import { DependentStructTypeNode } from './DependentStructTypeNode.js';

// A struct whose members can depend on the kernels' context, so a buffer only holds what the scene needs. A member is a
// type, or "{ type, isUsed }" to only include it when "isUsed( context )" is true. Members can be structs, by name, if
// they're in "dependencies".
export class ContextStructTypeNode extends DependentStructTypeNode {

	constructor( members, name, dependencies = [] ) {

		super( {}, name );
		this.members = members;
		this.allDependencies = dependencies;

	}

	_getUsedMembers( context ) {

		const result = {};
		for ( const [ name, member ] of Object.entries( this.members ) ) {

			if ( ! member.isUsed || member.isUsed( context ) ) {

				result[ name ] = member.type ?? member;

			}

		}

		return result;

	}

	// sets the members for the kernel being built
	_updateLayout( builder ) {

		const members = this._getUsedMembers( builder.getContext() );
		const types = Object.values( members );
		this.membersLayout = new StructTypeNode( members ).membersLayout;
		this.dependencies = this.allDependencies.filter( dependency => types.includes( dependency.name ) );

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
		for ( const [ name, type ] of Object.entries( this._getUsedMembers( context ) ) ) {

			const dependency = this.allDependencies.find( d => d.name === type );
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
