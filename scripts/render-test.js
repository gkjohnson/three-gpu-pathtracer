// Renders "test/render" with both backends in headless Chrome on SwiftShader's WebGPU adapter, so it
// runs on CI machines without a GPU. Fails on any page error, an unfinished render or black pixels.
// Each finished render is written to "test/render/output/<backend>.png".
import fs from 'fs';
import path from 'path';
import { createServer } from 'vite';
import puppeteer from 'puppeteer';
import { PNG } from 'pngjs';

const TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 250;
const OUTPUT_DIR = './test/render/output/';

// most pixels see the bright environment, so fully black ones come from NaNs or terminated paths. The
// values are linear, so dark shadows sit only a few levels above zero
const BLACK_LEVEL = 1;
const MAX_BLACK_SHARE = 0.01;

// the center of the glass sphere, so transmission has to render too
const GLASS_REGION = { x: 42, y: 29, width: 7, height: 7 };
const MIN_GLASS_LEVEL = 40;

const server = await createServer( {
	configFile: false,
	root: './test/render/',
	logLevel: 'error',
	server: { port: 0 },
} );
await server.listen();
const url = server.resolvedUrls.local[ 0 ];

const browser = await puppeteer.launch( {
	headless: true,
	args: [
		'--enable-unsafe-webgpu',
		'--use-webgpu-adapter=swiftshader',
		'--enable-features=Vulkan',
		'--no-sandbox',
	],
} );

let failed = false;
try {

	for ( const backend of [ 'wavefront', 'megakernel' ] ) {

		const passed = await renderBackend( backend );
		failed = failed || ! passed;

	}

} finally {

	await browser.close();
	await server.close();

}

process.exit( failed ? 1 : 0 );

async function renderBackend( backend ) {

	const page = await browser.newPage();
	const errors = [];
	page.on( 'pageerror', error => {

		console.error( `${ backend }: page error: ${ error.message }` );
		errors.push( error );

	} );
	page.on( 'console', message => {

		if ( message.type() === 'error' ) {

			console.error( `${ backend }: console error: ${ message.text() }` );
			errors.push( message.text() );

		}

	} );

	const start = performance.now();
	await page.goto( `${ url }?${ backend === 'megakernel' ? 'megakernel' : '' }` );

	const adapter = await page.evaluate( async () => {

		const { info } = await navigator.gpu.requestAdapter();
		return `${ info.vendor } ${ info.architecture } ${ info.description }`;

	} );
	console.log( `${ backend }: adapter ${ adapter }` );

	let stage;
	let state = null;
	while ( errors.length === 0 && performance.now() - start < TIMEOUT_MS ) {

		state = await page.evaluate( () => window.renderTest );
		if ( state.done ) {

			break;

		}

		if ( state.stage !== stage ) {

			stage = state.stage;
			console.log( `${ backend }: ${ stage } at ${ ( ( performance.now() - start ) / 1000 ).toFixed( 1 ) }s` );

		}

		await new Promise( resolve => setTimeout( resolve, POLL_MS ) );

	}

	const seconds = ( ( performance.now() - start ) / 1000 ).toFixed( 1 );
	if ( errors.length > 0 || ! state.done ) {

		console.error( `${ backend }: FAILED, ${ errors.length > 0 ? 'page errors' : 'timed out' } after ${ seconds }s` );
		await page.close();
		return false;

	}

	await page.close();

	const { size: width, size: height, pixels: data } = state;
	writeImage( path.join( OUTPUT_DIR, `${ backend }.png` ), data, width, height );

	let black = 0;
	for ( let i = 0; i < width * height; i ++ ) {

		if ( Math.max( data[ i * 4 ], data[ i * 4 + 1 ], data[ i * 4 + 2 ] ) < BLACK_LEVEL ) {

			black ++;

		}

	}

	let glassSum = 0;
	for ( let y = GLASS_REGION.y; y < GLASS_REGION.y + GLASS_REGION.height; y ++ ) {

		for ( let x = GLASS_REGION.x; x < GLASS_REGION.x + GLASS_REGION.width; x ++ ) {

			const i = ( y * width + x ) * 4;
			glassSum += ( data[ i ] + data[ i + 1 ] + data[ i + 2 ] ) / 3;

		}

	}

	const blackShare = black / ( width * height );
	const glassLevel = glassSum / ( GLASS_REGION.width * GLASS_REGION.height );
	const passed = blackShare <= MAX_BLACK_SHARE && glassLevel >= MIN_GLASS_LEVEL;
	console.log( `${ backend }: ${ passed ? 'passed' : 'FAILED' } in ${ seconds }s, black pixels ${ ( blackShare * 100 ).toFixed( 2 ) }% (at most ${ MAX_BLACK_SHARE * 100 }%), glass level ${ glassLevel.toFixed( 1 ) } (at least ${ MIN_GLASS_LEVEL })` );

	return passed;

}

// writes the linear pixels as an sRGB image, so it looks as it would on screen
function writeImage( filePath, data, width, height ) {

	const image = new PNG( { width, height } );
	for ( let i = 0; i < data.length; i ++ ) {

		image.data[ i ] = i % 4 === 3 ? data[ i ] : Math.round( 255 * linearToSRGB( data[ i ] / 255 ) );

	}

	fs.mkdirSync( path.dirname( filePath ), { recursive: true } );
	fs.writeFileSync( filePath, PNG.sync.write( image ) );
	console.log( `wrote ${ filePath }` );

}

function linearToSRGB( value ) {

	return value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow( value, 1 / 2.4 ) - 0.055;

}
