// Runs WordPress in memory, with WordPress Playground: no web server, no database server and
// nothing to clean up. WP-CLI is the released phar.

import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { loadNodeRuntime } from '@php-wasm/node';
import { bootWordPressAndRequestHandler } from '@wp-playground/wordpress';

const repository = join( import.meta.dirname, '..' );
const downloads = join( repository, 'node_modules', '.cache', 'permalink-guard' );
const content = '/wordpress/wp-content';

// The workflow sets PHP and WP to test the oldest and the newest versions.
export const versions = { php: process.env.PHP ?? '8.3', wordpress: process.env.WP ?? '7.2', wpCli: '3.0.1' };

async function download( url, attempts = 5 ) {
	const file = join( downloads, basename( url ) );
	if ( existsSync( file ) ) {
		return readFile( file );
	}
	try {
		const response = await fetch( url, { signal: AbortSignal.timeout( 120_000 ) } );
		if ( ! response.ok ) {
			throw new Error( `${ url } answered ${ response.status }` );
		}
		const data = Buffer.from( await response.arrayBuffer() );
		await mkdir( downloads, { recursive: true } );
		await writeFile( `${ file }.${ process.pid }`, data ); // Renamed once complete, as both test files can be here.
		await rename( `${ file }.${ process.pid }`, file );
		return data;
	} catch ( error ) {
		if ( attempts === 1 ) {
			throw error;
		}
		return download( url, attempts - 1 );
	}
}

// Copies a folder into the WordPress in memory, so that nothing there can change the original.
async function copy( php, from, to ) {
	php.mkdirTree( to );
	for ( const entry of await readdir( from, { withFileTypes: true } ) ) {
		if ( entry.isDirectory() ) {
			await copy( php, join( from, entry.name ), `${ to }/${ entry.name }` );
		} else {
			php.writeFile( `${ to }/${ entry.name }`, await readFile( join( from, entry.name ) ) );
		}
	}
}

export async function startSite() {
	const [ wordpress, sqlite, wpCli ] = await Promise.all( [
		download( `https://downloads.wordpress.org/release/wordpress-${ versions.wordpress }.zip` ),
		download( 'https://downloads.wordpress.org/plugin/sqlite-database-integration.3.2.1.zip' ),
		download( `https://github.com/wp-cli/wp-cli/releases/download/v${ versions.wpCli }/wp-cli-${ versions.wpCli }.phar` ),
	] );

	const handler = await bootWordPressAndRequestHandler( {
		createPhpRuntime: () => loadNodeRuntime( versions.php, { emscriptenOptions: { processId: 1 } } ),
		siteUrl: 'http://example.test',
		wordPressZip: new File( [ wordpress ], 'wordpress.zip' ),
		sqliteIntegrationPluginZip: new File( [ sqlite ], 'sqlite.zip' ),
		cookieStore: false,
		sapiName: 'cli-server', // PHP uses its opcode cache only under a name that it knows. WordPress starts three times as fast with it.
	} );
	const php = await handler.getPrimaryPhp();

	php.writeFile( '/tmp/wp-cli.phar', wpCli );
	await copy( php, join( import.meta.dirname, 'wp-content' ), content );
	php.mkdirTree( `${ content }/plugins/permalink-guard` );
	for ( const file of [ 'permalink-guard.php', 'uninstall.php' ] ) {
		php.writeFile( `${ content }/plugins/permalink-guard/${ file }`, await readFile( join( repository, file ) ) );
	}

	const added = new Set();

	return {
		// Opens an address like a browser.
		async view( url, cookie = '' ) {
			const response = await handler.request( { url, headers: { cookie } } );
			return { status: response.httpStatusCode, text: response.text };
		},

		// Runs PHP code inside WordPress and hands back what it returns.
		async run( code ) {
			const { text } = await php.run( {
				$_SERVER: { HTTP_HOST: 'example.test' },
				code: `<?php require '/wordpress/wp-load.php'; echo json_encode( ( static function () { ${ code } } )() );`,
			} );
			return JSON.parse( text );
		},

		// Runs WP-CLI in a PHP process of its own, on the same files and the same database.
		async wp( ...args ) {
			const { php: process, reap } = await handler.instanceManager.acquirePHPInstance();
			try {
				const run = await process.cli( [ 'php', '/tmp/wp-cli.phar', '--path=/wordpress', ...args ] );
				const [ output, errors, code ] = await Promise.all( [ run.stdoutText, run.stderrText, run.exitCode ] );
				if ( code !== 0 ) {
					throw new Error( `wp ${ args.join( ' ' ) }: ${ errors }${ output }` );
				}
			} finally {
				reap();
			}
		},

		// Returns what the spy has written down since the last call.
		events() {
			const file = '/tmp/spy.txt';
			const events = php.fileExists( file ) ? php.readFileAsText( file ).split( '\n' ).filter( Boolean ) : [];
			php.writeFile( file, '' );
			return events;
		},

		// Adds a file to wp-content.
		write( file, text ) {
			php.writeFile( `${ content }/${ file }`, text );
			added.add( file );
		},

		// Takes one of the added files out again, or all of them.
		remove( file ) {
			for ( const name of file ? [ file ] : added ) {
				php.unlink( `${ content }/${ name }` );
				added.delete( name );
			}
		},

		stop: () => handler[ Symbol.asyncDispose ](),
	};
}
