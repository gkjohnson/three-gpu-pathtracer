import fs from 'fs';
import puppeteer from 'puppeteer';

// Renders the "ciScreenshot" example with each path tracer backend and saves the canvas to "./screenshots/ci", to check
// whether CI can path trace with WebGPU. Expects the examples served at "URL"
const URL = process.env.URL ?? 'http://localhost:5173/ciScreenshot.html';
const SAMPLES = process.env.SAMPLES ?? 32;
const TIMEOUT = 10 * 60 * 1000;

// the flags three.js' e2e tests run WebGPU with
const flags = [
	'--hide-scrollbars',
	'--enable-unsafe-webgpu',
	'--enable-features=Vulkan',
	'--disable-vulkan-surface',
	'--ignore-gpu-blocklist',
	'--disable-gpu-driver-bug-workarounds',
	'--disable-gpu-watchdog',
	'--no-sandbox',
];

fs.mkdirSync( './screenshots/ci', { recursive: true } );
const browser = await puppeteer.launch( {
	headless: process.env.CI ? false : 'new',
	args: flags,
	protocolTimeout: TIMEOUT,
	defaultViewport: { width: 256, height: 256 },
} );

let failed = false;
try {

	for ( const megakernel of [ 0, 1 ] ) {

		const name = megakernel ? 'megakernel' : 'wavefront';
		const page = await browser.newPage();
		page.on( 'console', message => console.log( `[${ name }] ${ message.type() }: ${ message.text() }` ) );
		page.on( 'pageerror', error => console.log( `[${ name }] pageerror: ${ error.message }` ) );

		await page.goto( `${ URL }?megakernel=${ megakernel }&samples=${ SAMPLES }`, { timeout: 60000 } );
		await page.waitForFunction( () => window.result, { timeout: TIMEOUT, polling: 1000 } );
		const result = await page.evaluate( () => window.result );
		console.log( `[${ name }]`, JSON.stringify( result ) );

		await page.screenshot( { path: `./screenshots/ci/${ name }.png` } );
		failed = failed || result.error !== null || result.backend !== 'WebGPU';
		await page.close();

	}

} finally {

	await browser.close();

}

process.exit( failed ? 1 : 0 );
