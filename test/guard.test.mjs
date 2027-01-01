// The accident and the repair, on a real WordPress with the real WP-CLI.
// The tests build on each other and run in this order.

import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { startSite, versions } from './site.mjs';

const resource = '/resource/example/'; // A page of a post type that the theme registers.
const library = '/library/all.xml'; // An address that a plugin adds.
const page = '/sample-page/';

let site;
let admin; // The login cookies of the administrator.
let complete; // The stored list of the healthy site.
let damaged; // The same list after WP-CLI was there.

const accident = async () => {
	await site.run( `update_option( 'db_upgraded', true );` );
	await site.wp( 'plugin', 'list', '--skip-plugins', '--skip-themes' );
};

const storedList = async () => Object.entries( await site.run( `return get_option( 'rewrite_rules' );` ) );
const without = ( text ) => complete.filter( ( [ pattern ] ) => ! pattern.includes( text ) );
const withoutFeed = ( list ) => list.map( ( [ pattern, query ] ) => [ pattern.replace( '|podcast)', ')' ), query ] );

// Moves the last rebuild into the past.
const later = ( minutes ) =>
	`$log = get_option( 'permalink_guard' ); $log['tried'] -= ${ minutes * 60 }; update_option( 'permalink_guard', $log );`;
const letPass = ( minutes ) => site.run( later( minutes ) );

// Stores a list, by default so late that the next page view may rebuild it.
const store = ( list, minutes = 11 ) => {
	const data = Buffer.from( JSON.stringify( Object.fromEntries( list ) ) ).toString( 'base64' );
	return site.run( `update_option( 'rewrite_rules', json_decode( base64_decode( '${ data }' ), true ) ); ${ later( minutes ) }` );
};

const status = async ( url, cookie ) => ( await site.view( url, cookie ) ).status;
const text = async ( url, cookie ) => ( await site.view( url, cookie ) ).text;
const log = () => site.run( `return get_option( 'permalink_guard' );` );
const rebuilds = () => site.events().filter( ( event ) => event === 'rebuild' ).length;
const health = () =>
	site.run( `$tests = apply_filters( 'site_status_tests', array() ); return $tests['direct']['permalink_guard']['test']();` );

before( async () => {
	site = await startSite();
	await site.run( `
		update_option( 'permalink_structure', '/%postname%/' );
		update_option( 'active_plugins', array( 'library.php' ) );
		switch_theme( 'plain' );
	` );
	await site.run( `
		wp_insert_post( array( 'post_type' => 'resource', 'post_title' => 'Example', 'post_status' => 'publish' ) );
		wp_set_object_terms( 1, 'garden', 'topic' );
		flush_rewrite_rules( false );
	` );
	admin = await site.run( `
		$expires = time() + HOUR_IN_SECONDS;
		return LOGGED_IN_COOKIE . '=' . wp_generate_auth_cookie( 1, $expires, 'logged_in' )
			. '; ' . AUTH_COOKIE . '=' . wp_generate_auth_cookie( 1, $expires, 'auth' );
	` );
	complete = await storedList();
} );

afterEach( () => site?.remove() ); // The files that the test has added.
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

test( 'With the plugin', async ( t ) => {
	await site.run( `update_option( 'active_plugins', array( 'library.php', 'permalink-guard/permalink-guard.php' ) );` );
	await site.run( `return true;` ); // Fails here if the plugin does not load.

	await t.test( 'the first view of a dead page works, and the list is complete again', async () => {
		assert.equal( await text( resource ), 'page: Example' );
		assert.deepEqual( await storedList(), complete );
	} );

	await t.test( 'so does the first view of a dead plugin address', async () => {
		await store( damaged );
		assert.equal( await text( library ), 'the library' );
		assert.deepEqual( await storedList(), complete );
	} );

	await t.test( 'a healthy site costs no query and no write', async () => {
		site.events();
		for ( const url of [ '/', resource, library, page, '/nothing/', '/feed/', '/wp-json/', '/wp-login.php', '/wp-cron.php' ] ) {
			await site.view( url );
		}
		assert.deepEqual( site.events(), [] );
		assert.equal( await site.run( `return isset( wp_load_alloptions()['permalink_guard'] );` ), false ); // Nor is the log loaded.
	} );

	await t.test( 'there is at most one rebuild in ten minutes', async () => {
		await store( damaged, 9 );
		site.events();
		assert.equal( await status( resource ), 404 );
		assert.equal( rebuilds(), 0 );

		await letPass( 2 );
		assert.equal( await status( resource ), 200 );
		assert.equal( rebuilds(), 1 );
	} );

	await t.test( 'WP-CLI, AJAX, the admin area, recovery mode and theme previews leave the list alone', async () => {
		await store( damaged );
		site.events();

		await site.wp( 'eval', 'wp();' ); // Looks an address up, like a page view.
		assert.deepEqual( site.events(), [] );
		for ( const [ url, cookie ] of [
			[ '/wp-admin/admin-ajax.php?action=heartbeat' ],
			[ '/?as=ajax' ],
			[ '/?as=installing' ],
			[ '/?as=recovery-mode' ],
			[ '/?wp_theme_preview=plain' ],
			[ `/?customize_changeset_uuid=${ crypto.randomUUID() }`, admin ],
			[ '/wp-admin/edit.php', admin ],
		] ) {
			assert.equal( await status( url, cookie ), 200, url );
			assert.deepEqual( site.events(), [], url );
		}

		await site.view( '/' );
		assert.deepEqual( site.events().filter( ( event ) => event !== 'log' ), [ 'rebuild', 'write' ] ); // And no hard flush.
	} );

	await t.test( 'each kind of rule is noticed when it alone is gone', async () => {
		for ( const list of [ ...[ 'library/', 'resource/', 'topic/', 'print(' ].map( without ), withoutFeed( complete ) ] ) {
			assert.notDeepEqual( list, complete );
			await store( list );
			await site.view( '/' );
			assert.deepEqual( await storedList(), complete );
		}
	} );

	await t.test( 'the same loss is repaired every time', async () => {
		// The smallest loss: one plugin adds a feed and nothing else. WP-CLI takes out no rule, only this name in some patterns.
		site.write(
			'plugins/podcast.php',
			`<?php add_action( 'init', function () { add_feed( 'podcast', function () { exit( 'the podcast' ); } ); } );`
		);
		site.write(
			'mu-plugins/only-podcast.php',
			`<?php
			add_filter( 'option_active_plugins', fn() => array( 'podcast.php', 'permalink-guard/permalink-guard.php' ) );
			add_action( 'init', function () { unregister_post_type( 'resource' ); }, 11 );`
		);
		await site.run( `flush_rewrite_rules( false );` );
		const healthy = await storedList();

		for ( const time of [ 'first', 'second' ] ) {
			await accident();
			assert.deepEqual( await storedList(), withoutFeed( healthy ) );
			await letPass( 24 * 60 );
			assert.equal( await text( '/feed/podcast/' ), 'the podcast', `${ time } accident` );
			assert.deepEqual( await storedList(), healthy );
		}
	} );

	await t.test( 'permalinks with a tag of a plugin come back as well', async () => {
		// Without the plugin WordPress does not know the tag and writes broken rules.
		site.write( 'mu-plugins/permalinks.php', `<?php add_filter( 'pre_option_permalink_structure', fn() => '/%topic%/%postname%/' );` );
		await site.run( `flush_rewrite_rules( false );` );
		const healthy = await storedList();
		await accident();
		assert.ok( ( await storedList() ).some( ( [ , query ] ) => query.startsWith( 'index.php?%topic%$matches' ) ) );
		await letPass( 11 );
		assert.equal( await text( '/garden/hello-world/' ), 'page: Hello world!' );
		assert.deepEqual( await storedList(), healthy );
	} );

	await t.test( 'a rebuild that crashes is not repeated on every page view', async () => {
		site.write( 'mu-plugins/crash.php', `<?php add_action( 'generate_rewrite_rules', function () { throw new Exception( 'crash' ); } );` );
		await store( damaged );
		assert.equal( await status( page ), 500 );
		assert.equal( await status( page ), 200 );
	} );

	await t.test( 'there is no rebuild if its time cannot be saved', async () => {
		site.write( 'mu-plugins/read-only.php', `<?php add_filter( 'pre_update_option_permalink_guard', fn( $new, $old ) => $old, 10, 2 );` );
		await site.run( `delete_option( 'permalink_guard' );` );
		site.events();
		await site.view( page );
		assert.equal( rebuilds(), 0 );
		site.remove();
		await site.view( page );
		assert.deepEqual( await storedList(), complete );
	} );

	await t.test( 'an empty list and plain permalinks are left to WordPress', async () => {
		await store( [] );
		const lastRebuild = await log();
		assert.equal( await status( resource ), 200 );
		assert.deepEqual( await storedList(), complete );
		assert.deepEqual( await log(), lastRebuild );

		site.write( 'mu-plugins/permalinks.php', `<?php add_filter( 'pre_option_permalink_structure', fn() => '' );` );
		await store( damaged );
		site.events();
		assert.equal( await text( '/?resource=example' ), 'page: Example' );
		assert.deepEqual( site.events(), [] );
	} );

	await t.test( 'Site Health tells what is missing and what was repaired', async () => {
		const rules = [
			'^library/(?&lt;shelf&gt;[a-z]+)\\.xml$',
			'topic/([^/]+)',
			'resource/([^/]+)',
			'print(/(.*))?/?$',
			'feed|rdf|rss|rss2|atom|podcast',
		].map( ( rule ) => `<li><code>${ rule }</code></li>` ).join( '' );
		await store( damaged );
		await site.run( `delete_option( 'permalink_guard' );` );

		const ill = await health();
		assert.equal( ill.status, 'recommended' );
		assert.equal( ill.label, 'Permalink rules are missing' );
		assert.ok( ill.description.includes( rules ) );

		await site.view( '/' );
		const well = await health();
		assert.equal( well.status, 'good' );
		assert.equal( well.label, 'The permalink rules are in order' );
		assert.match( well.description, /The list was last repaired on .* These rules had been missing:/ );
		assert.ok( well.description.includes( rules ) );
	} );

	for ( const more of [ 0, 2000 ] ) {
		await t.test( `the check is cheap, with ${ more } more rules`, async () => {
			const [ rules, check, rebuild ] = await site.run( `
				for ( $i = 0; $i < ${ more }; $i++ ) {
					add_rewrite_rule( "^region-$i/([^/]+)/?$", "index.php?region=$i", 'top' );
				}
				$list   = ( clone $GLOBALS['wp_rewrite'] )->rewrite_rules();
				$median = static function ( $work ) {
					for ( $i = 0; $i < 101; $i++ ) {
						$start = hrtime( true );
						$work();
						$times[] = hrtime( true ) - $start;
					}
					sort( $times );
					return round( $times[50] / 1e6, 2 );
				};
				return array(
					count( $list ),
					$median( fn() => Permalink_Guard\\missing_rules( $list ) ),
					$median( fn() => ( clone $GLOBALS['wp_rewrite'] )->rewrite_rules() ),
				);
			` );
			t.diagnostic( `${ rules } rules: the check takes ${ check } ms, building the whole list ${ rebuild } ms` );
			assert.ok( check < rebuild );
		} );
	}
} );

test( 'When page views do not register the same rules', async ( t ) => {
	await t.test( 'a view that loads fewer plugins finds nothing missing', async () => {
		site.write(
			'mu-plugins/fewer.php',
			`<?php add_filter( 'option_active_plugins', fn( $plugins ) => array_diff( $plugins, array( 'library.php' ) ) );`
		);
		await store( complete );
		site.events();
		assert.equal( await text( page ), 'page: Sample Page' );
		assert.deepEqual( site.events(), [] );
	} );

	await t.test( 'one view does not take out the rules of the others', async () => {
		// Under /es/ the post type has a Spanish slug, and the plugin Library is not loaded.
		site.write(
			'mu-plugins/spanish.php',
			`<?php
			if ( 0 === strpos( $_SERVER['REQUEST_URI'] ?? '', '/es/' ) ) {
				$_SERVER['REQUEST_URI'] = substr( $_SERVER['REQUEST_URI'], 3 );
				add_filter( 'register_resource_post_type_args', fn( $args ) => array( 'rewrite' => array( 'slug' => 'recurso' ) ) + $args );
				add_filter( 'option_active_plugins', fn( $plugins ) => array_diff( $plugins, array( 'library.php' ) ) );
			}`
		);
		const spanish = '/es/recurso/example/';
		const before = [ ...complete, [ 'elsewhere/?$', 'index.php?elsewhere=1' ] ]; // One at the end, where add_rewrite_rule() puts it.
		await store( before );
		assert.equal( await text( spanish ), 'page: Example' );
		const patterns = before.map( ( [ pattern ] ) => pattern );
		assert.deepEqual( ( await storedList() ).filter( ( [ pattern ] ) => patterns.includes( pattern ) ), before );
		assert.match( await text( '/topic/garden/feed/' ), /<title>Hello world!</ ); // No new rule stands in the way of an old one.

		for ( const time of [ 'first', 'second' ] ) {
			await store( damaged );
			assert.equal( await text( spanish ), 'page: Example', `${ time } accident` );
			await letPass( 11 );
			assert.equal( await text( resource ), 'page: Example', `${ time } accident` );
			assert.equal( await text( library ), 'the library', `${ time } accident` );
			assert.equal( await text( spanish ), 'page: Example', `${ time } accident` );
		}
	} );

	await t.test( 'nor those of the admin area, which a repair cannot bring back, as Site Health says', async () => {
		site.write(
			'mu-plugins/reports.php',
			`<?php
			if ( is_admin() ) {
				add_action( 'init', fn() => add_rewrite_rule( '^reports/(.+)/?$', 'index.php?page_id=$matches[1]', 'top' ) );
			}`
		);
		await site.view( '/wp-admin/options-permalink.php', admin ); // Builds the list.
		await store( ( await storedList() ).filter( ( [ pattern ] ) => ! pattern.includes( 'library' ) ) );
		assert.equal( await text( library ), 'the library' );
		assert.equal( await text( '/reports/2/' ), 'page: Sample Page' );

		await store( damaged );
		assert.equal( await text( library ), 'the library' );
		assert.equal( await status( '/reports/2/' ), 404 );
		const [ , data ] = ( await text( '/wp-admin/site-health.php', admin ) ).match( /var SiteHealth = (.+);\n/ );
		const { description } = JSON.parse( data ).site_status.direct.find( ( result ) => result.test === 'permalink_guard' );
		assert.ok( description.includes( 'If not, only a visit to Settings &gt; Permalinks does:</p><ul><li><code>^reports/' ) );
	} );
} );

test( 'When a plugin changes the rules or the list', async ( t ) => {
	await t.test( 'what it leaves out on purpose does not stay in the list', async () => {
		// The rules for post formats are left out. An accident brings them back. It also leaves the rules of the post type
		// here, as WP-CLI does load this folder, but with WordPress's own feeds only.
		site.write(
			'mu-plugins/notice.php',
			`<?php
			add_filter( 'post_format_rewrite_rules', '__return_empty_array' );
			add_action( 'init', fn() => register_post_type( 'notice', array( 'public' => true ) ) );`
		);
		await site.run( `flush_rewrite_rules( false );` );
		const healthy = await storedList();
		await store( [ ...damaged, ...withoutFeed( healthy.filter( ( [ pattern ] ) => pattern.startsWith( 'notice/' ) ) ) ] );
		await site.view( '/' );
		assert.deepEqual( await storedList(), healthy );
		site.events();
		await site.view( '/' );
		assert.deepEqual( site.events(), [] ); // Nor does anything seem to be missing.

		// No rule of WordPress itself may pass for one of a plugin. But one that leads to a fixed page does.
		await store( damaged );
		assert.deepEqual( await site.run( `return Permalink_Guard\\list_to_store( array(), get_option( 'rewrite_rules' ) );` ), [] );
		const sale = { '^sale/?$': 'index.php?pagename=sample-page' };
		assert.deepEqual( await site.run( `return Permalink_Guard\\list_to_store( array(), json_decode( '${ JSON.stringify( sale ) }', true ) );` ), sale );
	} );

	await t.test( 'a rule that it leaves out costs one rebuild, not one every ten minutes', async () => {
		site.write(
			'mu-plugins/no-library.php',
			`<?php add_filter( 'rewrite_rules_array', fn( $rules ) => array_diff( $rules, array( 'index.php?library=1' ) ) );`
		);
		// The list as the filter wants it, and a rule of another page view that looks like one of WordPress itself.
		const wanted = [ ...without( 'library/' ), [ 'n/([0-9]+)/?$', 'index.php?p=$matches[1]' ] ];
		await store( wanted );
		site.events();
		await site.view( '/' );
		assert.equal( rebuilds(), 1 );
		assert.deepEqual( await storedList(), wanted ); // Nothing came back, so the rebuild was not saved.

		for ( let i = 0; i < 3; i++ ) {
			await letPass( 11 );
			await site.view( '/' );
		}
		assert.equal( rebuilds(), 0 );
		const { status: color, description } = await health();
		assert.equal( color, 'good' );
		assert.match( description, /a rebuild did not bring them back/ );

		await store( damaged );
		assert.equal( await status( resource ), 200 );
		assert.equal( await status( library ), 404 );
	} );

	await t.test( 'rules that it adds on every read do not stop a repair', async () => {
		// Yoast SEO registers the rules for its sitemaps, takes them out before the list is saved and adds them on every read.
		site.write(
			'mu-plugins/on-read.php',
			`<?php
			$maps = array();
			foreach ( range( 1, 9 ) as $i ) {
				$maps[ "^map-$i$" ] = "index.php?map=$i";
			}
			add_action( 'init', fn() => $GLOBALS['wp_rewrite']->extra_rules_top += $maps );
			add_filter( 'option_rewrite_rules', fn( $list ) => $maps + $list );
			add_filter( 'sanitize_option_rewrite_rules', fn( $list ) => array_diff_key( $list, $maps ) );`
		);
		await store( damaged );
		assert.equal( await text( resource ), 'page: Example' );
		site.remove();
		assert.deepEqual( await storedList(), complete );
	} );

	await t.test( 'a list that it translates on every read costs one rebuild per rule and stays the same', async () => {
		site.write(
			'mu-plugins/translate.php',
			`<?php
			$slugs = array( '/es/' => array( 'resource/', 'recurso/' ), '/fr/' => array( 'topic/', 'sujet/' ) );
			$slug  = $slugs[ substr( $_SERVER['REQUEST_URI'] ?? '', 0, 4 ) ] ?? array( '', '' );
			add_filter( 'option_rewrite_rules', fn( $list ) => array_combine( str_replace( $slug[0], $slug[1], array_keys( $list ) ), $list ) );`
		);
		await store( complete );
		await site.run( `delete_option( 'permalink_guard' );` );
		site.events();
		for ( const url of [ '/es/', '/fr/', '/es/', '/fr/' ] ) {
			await site.view( url );
			await letPass( 11 );
		}
		assert.equal( rebuilds(), 2 );
		assert.deepEqual( await storedList(), complete );
	} );

	await t.test( 'a list that was built in the same request is not checked', async () => {
		// WooCommerce, for example, rebuilds the list on a page view and takes some rules out in a filter.
		site.write(
			'mu-plugins/rebuild.php',
			`<?php
			add_action( 'init', 'flush_rewrite_rules' );
			add_filter( 'rewrite_rules_array', fn( $rules ) => preg_grep( '/embed=/', $rules, PREG_GREP_INVERT ) );`
		);
		site.events();
		await site.view( '/' );
		assert.deepEqual( site.events(), [ 'rebuild', 'write' ] );
		assert.equal( ( await health() ).status, 'good' );
	} );

	await t.test( 'feeds and endpoints that are not arrays do no harm, as in WordPress itself', async () => {
		await store( complete );
		for ( const value of [ 'false', 'null', `''`, `'rss2'` ] ) {
			site.write(
				'mu-plugins/not-arrays.php',
				`<?php add_action( 'init', function () { $GLOBALS['wp_rewrite']->feeds = ${ value }; $GLOBALS['wp_rewrite']->endpoints = null; }, 99 );`
			);
			assert.equal( await text( page ), 'page: Sample Page', value );
		}
	} );
} );

test( 'Uninstalling leaves nothing behind', async () => {
	assert.notEqual( await log(), false );
	await site.wp( 'plugin', 'uninstall', 'permalink-guard', '--deactivate', '--skip-delete' );
	assert.equal( await log(), false );
} );
