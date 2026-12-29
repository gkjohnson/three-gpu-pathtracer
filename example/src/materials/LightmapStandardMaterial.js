import { IrradianceNode, MeshStandardNodeMaterial } from 'three/webgpu';

// sets the diffuse light, dropping what the env map added before it
class LightmapIrradianceNode extends IrradianceNode {

	static get type() {

		return 'LightmapIrradianceNode';

	}

	setup( builder ) {

		builder.context.irradiance.assign( this.node );

	}

}

/**
 * A standard material whose lightmap holds all of the diffuse light, so the env map only adds reflections.
 */
export class LightmapStandardMaterial extends MeshStandardNodeMaterial {

	static get type() {

		return 'LightmapStandardMaterial';

	}

	setupLightMap( builder ) {

		const irradianceNode = super.setupLightMap( builder );
		return irradianceNode && new LightmapIrradianceNode( irradianceNode.node );

	}

}
