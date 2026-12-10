function uuidSort( a, b ) {

	if ( a.uuid < b.uuid ) return 1;
	if ( a.uuid > b.uuid ) return - 1;
	return 0;

}

// textures are unique by their image, its version and their color space, since each color space can be written to the
// texture atlas differently
export function getTextureHash( t ) {

	return `${ t.source.uuid }:${ t.source.version }:${ t.colorSpace }`;

}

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

	return lights.sort( uuidSort );

}
