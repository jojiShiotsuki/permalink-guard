// The accident and the repair, on a real WordPress with the real WP-CLI.
// The tests build on each other and run in this order.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startSite, versions } from './site.mjs';

const resource = '/resource/example/'; // A page of a post type that the theme registers.
const library = '/library/all.xml'; // An address that a plugin adds.
const page = '/sample-page/';

let site;
let admin; // The login cookies of the administrator.
let complete; // The stored list of the healthy site.
let damaged; // The same list after WP-CLI was there.

const storedList = async () => Object.entries( await site.run( `return get_option( 'rewrite_rules' );` ) );
const status = async ( url, cookie ) => ( await site.view( url, cookie ) ).status;
const text = async ( url ) => ( await site.view( url ) ).text;

before( async () => {
	site = await startSite();
	await site.run( `
		update_option( 'permalink_structure', '/%postname%/' );
		update_option( 'active_plugins', array( 'library.php' ) );
		switch_theme( 'plain' );
	` );
	await site.run( `
		wp_insert_post( array( 'post_type' => 'resource', 'post_title' => 'Example', 'post_status' => 'publish' ) );
		flush_rewrite_rules( false );
	` );
	admin = await site.run( `
		$expires = time() + HOUR_IN_SECONDS;
		return LOGGED_IN_COOKIE . '=' . wp_generate_auth_cookie( 1, $expires, 'logged_in' )
			. '; ' . AUTH_COOKIE . '=' . wp_generate_auth_cookie( 1, $expires, 'auth' );
	` );
	complete = await storedList();
} );

after( () => site?.stop() );

test( `Without the plugin (WordPress ${ versions.wordpress }, WP-CLI ${ versions.wpCli }, PHP ${ versions.php })`, async ( t ) => {
	await t.test( 'every address works', async () => {
		assert.equal( await text( resource ), 'page: Example' );
		assert.equal( await text( library ), 'the library' );
		assert.equal( await text( page ), 'page: Sample Page' );
	} );

	await t.test( 'an update and one WP-CLI command take out the rules of the theme and the plugin', async () => {
		// The end of an update: WordPress finds its database one version behind and updates it.
		await site.run( `
			update_option( 'db_version', get_option( 'db_version' ) - 1 );
			require ABSPATH . 'wp-admin/includes/upgrade.php';
			wp_upgrade();
		` );
		assert.deepEqual( await storedList(), complete );

		await site.wp( 'plugin', 'list', '--skip-plugins', '--skip-themes' );
		damaged = await storedList();
		assert.ok( damaged.length < complete.length );
		t.diagnostic( `${ damaged.length } of ${ complete.length } rules are left` );

		assert.equal( await status( resource ), 404 );
		assert.equal( await status( library ), 404 );
		assert.equal( await status( page ), 200 );
		assert.equal( await text( '/?resource=example' ), 'page: Example' );
	} );

	await t.test( 'they stay dead, even after a visit to the admin area', async () => {
		for ( const url of [ '/', page, '/nothing/', '/feed/', '/wp-json/', '/wp-login.php', '/wp-cron.php' ] ) {
			await site.view( url );
		}
		assert.equal( await status( '/wp-admin/', admin ), 200 );
		assert.deepEqual( await storedList(), damaged );
	} );
} );
