// The same accident on a network of two sites, with the plugin active for the whole network.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startSite } from './site.mjs';

let site;

const damage = async ( id, url ) => {
	await site.run( `update_blog_option( ${ id }, 'db_upgraded', true );` );
	await site.wp( 'plugin', 'list', '--skip-plugins', '--skip-themes', `--url=${ url }` );
};
const repaired = () =>
	site.run( `return array_map( fn( $id ) => false !== get_blog_option( $id, 'permalink_guard' ), array( 1, 2 ) );` );

before( async () => {
	site = await startSite();
	await site.wp( 'core', 'multisite-convert', '--title=Network' );
	await site.wp( 'site', 'create', '--slug=second' );
	await site.run( `
		update_site_option( 'active_sitewide_plugins', array( 'library.php' => 1, 'permalink-guard/permalink-guard.php' => 1 ) );
		foreach ( array( 1, 2 ) as $id ) {
			update_blog_option( $id, 'permalink_structure', '/%postname%/' );
			update_blog_option( $id, 'rewrite_rules', '' );
		}
	` );
} );

after( () => site?.stop() );

test( 'On a network', async ( t ) => {
	await site.run( `return true;` ); // Fails here if the plugin does not load.

	await t.test( 'each site is repaired on its own', async () => {
		assert.equal( ( await site.view( '/second/library/all.xml' ) ).text, 'the library' );
		await damage( 2, 'http://example.test/second/' );
		assert.equal( ( await site.view( '/second/library/all.xml' ) ).text, 'the library' );
		assert.deepEqual( await repaired(), [ false, true ] );
	} );

	await t.test( 'the activation page, which loads only the plugins of the network, leaves the list alone', async () => {
		await site.view( '/' );
		await damage( 1, 'http://example.test/' );
		site.events();
		await site.view( '/wp-activate.php' );
		assert.deepEqual( site.events(), [] );
		assert.equal( ( await site.view( '/library/all.xml' ) ).text, 'the library' );
		assert.deepEqual( await repaired(), [ true, true ] );
	} );

	await t.test( 'uninstalling deletes the log of every site', async () => {
		await site.wp( 'plugin', 'uninstall', 'permalink-guard', '--deactivate', '--skip-delete' );
		assert.deepEqual( await repaired(), [ false, false ] );
	} );
} );
