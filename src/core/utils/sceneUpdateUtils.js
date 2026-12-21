// textures are unique by their image, its version and their color space, since each color space can be written to the
// texture atlas differently
export function getTextureHash( t ) {

	return `${ t.source.uuid }:${ t.source.version }:${ t.colorSpace }`;

}

// the lights in scene order, which is the same on every load, unlike their random uuids, so the light sampled at each
// vertex and the image are too
export function getLights( scene ) {

	const lights = [];
	scene.traverseVisible( c => {

		if (
			c.isRectAreaLight ||
			c.isSpotLight ||
			c.isPointLight ||
			c.isDirectionalLight ||
			c.isSunLight
		) {

			lights.push( c );

		}

	} );

	return lights;

}
