// A new version of the same image must keep its atlas index. Different color
// spaces can require different encodings, so they get separate entries.
export function getTextureKey( t ) {

	return `${ t.source.uuid }:${ t.colorSpace }`;

}

// Only the atlas needs the version to detect when to repack the pixels.
export function getTextureHash( t ) {

	return `${ getTextureKey( t ) }:${ t.source.version }`;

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
