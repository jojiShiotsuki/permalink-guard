<?php
/**
 * Plugin Name:       Permalink Guard
 * Description:       Notices when rewrite rules of plugins or the theme are missing from the list WordPress has stored, and puts them back on the first page view.
 * Version:           1.0.0
 * Requires at least: 6.4
 * Requires PHP:      7.4
 * Author:            Joji Shiotsuki
 * Author URI:        https://jojishiotsuki.com
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       permalink-guard
 * Update URI:        false
 *
 * @package Permalink_Guard
 */

namespace Permalink_Guard;

defined( 'ABSPATH' ) || exit;

const OPTION = 'permalink_guard';
const PAUSE  = 10 * MINUTE_IN_SECONDS; // Between two rebuilds.

add_filter( 'do_parse_request', __NAMESPACE__ . '\guard' );
add_filter( 'site_status_tests', __NAMESPACE__ . '\add_health_test' );

/**
 * Checks the stored list right before WordPress looks the requested address up in it.
 *
 * This is the moment at which WordPress itself rebuilds an empty list. Everything is registered
 * by now, and a list that is repaired here already serves this page view.
 *
 * @param bool $parse Whether WordPress looks the address up. Passed on as it is.
 * @return bool
 */
function guard( $parse ) {
	if ( is_full_page_view() ) {
		repair();
	}

	return $parse;
}

/**
 * Tells whether this is a page view with all plugins and the active theme loaded.
 *
 * In any other request a rebuild would lose the rules of whatever is not loaded.
 *
 * @return bool
 */
function is_full_page_view() {
	return ! is_admin()
		&& ! wp_doing_ajax()
		&& ! wp_installing()
		&& ! wp_is_recovery_mode() // Leaves out what has crashed.
		&& ! is_customize_preview() // Can run another theme, and so can the preview of the site editor.
		&& ! isset( $_GET['wp_theme_preview'] ) // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		&& ! ( defined( 'WP_CLI' ) && WP_CLI ); // Can skip plugins and themes.
}

/**
 * Rebuilds the stored list if rules are missing, at most once in ten minutes.
 *
 * Each missing rule gets one rebuild, and another one only after somebody else has changed the
 * list. Otherwise there could be no end: Polylang, for example, can store the archive rules of a
 * post type only with the language in front, and no rebuild brings the plain ones back.
 */
function repair() {
	$list    = list_to_check();
	$missing = $list ? missing_rules( $list ) : array();

	if ( ! $missing ) {
		return;
	}

	$stored = stored_list();
	$log    = read_log( $stored );

	if ( ! array_diff( $missing, $log['known'] ) || time() - $log['tried'] < PAUSE ) {
		return;
	}

	// Saved before the rebuild, so that a rebuild that crashes is not repeated on every page view.
	$log['tried'] = time();
	if ( ! update_option( OPTION, $log, false ) ) {
		return;
	}

	// A rebuild that brings nothing back is not saved.
	$save = static function ( $rebuilt, $old ) use ( $missing, $stored ) {
		return array_diff( $missing, missing_rules( $rebuilt ) ) ? list_to_store( $rebuilt, $stored ) : $old;
	};
	add_filter( 'pre_update_option_rewrite_rules', $save, 10, 2 );
	flush_rewrite_rules( false );
	remove_filter( 'pre_update_option_rewrite_rules', $save );

	$restored = array_diff( $missing, missing_rules( get_option( 'rewrite_rules' ) ) );

	if ( $restored ) {
		$log['repaired'] = $log['tried'];
		$log['restored'] = array_values( $restored );
	}
	$log['known']       = array_values( array_unique( array_merge( $log['known'], $missing ) ) );
	$log['fingerprint'] = fingerprint( stored_list() );

	update_option( OPTION, $log, false );
}

/**
 * Returns the list as WordPress reads it, or an empty array if there is nothing to check.
 *
 * Plain permalinks need no list, and WordPress fills an empty one by itself. A list that was
 * built in this request is as complete as it can be. Building it also adds the rules of post
 * types and taxonomies to extra_rules_top, even those that a filter takes out afterwards.
 *
 * @return string[]
 */
function list_to_check() {
	$list = get_option( 'rewrite_rules' );

	if ( ! $list || ! $GLOBALS['wp_rewrite']->using_permalinks() || did_action( 'generate_rewrite_rules' ) ) {
		return array();
	}

	return $list;
}

/**
 * Returns the list as it is stored.
 *
 * Some plugins change it each time it is read, as Yoast SEO does to add the rules for its
 * sitemaps. The filter here runs before theirs.
 *
 * @return string[]
 */
function stored_list() {
	$stored = array();
	$keep   = static function ( $value ) use ( &$stored ) {
		$stored = $value;
		return $value;
	};
	add_filter( 'option_rewrite_rules', $keep, PHP_INT_MIN );
	get_option( 'rewrite_rules' );
	remove_filter( 'option_rewrite_rules', $keep, PHP_INT_MIN );

	return (array) $stored;
}

/**
 * Returns the list to store after a rebuild.
 *
 * The rebuilt list holds only what this page view has registered. Others can register something
 * else, because a plugin uses slugs in the visitor's language, or is loaded only for some
 * addresses or in the admin area. If the stored list has such rules, all of its rules stay, and
 * the new ones are added where the rebuilt list has them. The order matters, as WordPress takes
 * the first rule that matches.
 *
 * Three kinds of rules are no reason to keep the stored list. WordPress's own, because a filter can
 * leave them out on purpose. They ask only for the query variables below, and take the values of
 * the first group from the address. Rules for feeds, because their patterns change with every feed
 * that comes back. And broken ones, which have a tag like %topic% in the query because the plugin
 * that registers it was not loaded.
 *
 * @param string[] $rebuilt The rebuilt list.
 * @param string[] $stored  The stored list.
 * @return string[]
 */
function list_to_store( $rebuilt, $stored ) {
	$own = '(?:attachment|author_name|category_name|cpage|day|hour|minute|monthnum|name|p|page|paged|pagename|post_format'
		. '|s|second|tag|year)=\$matches'
		. '|(?:activate|embed|error|favicon|random|register|rest_route|robots|signup|sitemap[a-z-]*|tb)=';

	$others = array_diff_key( $stored, $rebuilt );
	$others = preg_grep( '/[?&]feed=|%\$matches/', $others, PREG_GREP_INVERT );
	$others = preg_grep( "/[?&](?!&|$own)/", $others ); // Some queries of WordPress begin with "?&".

	if ( ! $others ) {
		return $rebuilt;
	}

	// Cuts the stored list into blocks that end with a rule which the rebuilt list has as well.
	$blocks = array();
	$block  = array();
	foreach ( $stored as $pattern => $query ) {
		$block[ $pattern ] = $query;
		if ( isset( $rebuilt[ $pattern ] ) ) {
			$blocks[ $pattern ] = $block;
			$block              = array();
		}
	}

	$list = array();
	foreach ( $rebuilt as $pattern => $query ) {
		$list += $blocks[ $pattern ] ?? array( $pattern => $query );
	}

	return $list + $block;
}

/**
 * Returns what is registered in this request but not in a list of rules.
 *
 * The complete check would be to build the whole list again and compare. That runs the rewrite
 * filters of every plugin on every page view, and took 0.3 to 3.5 ms on eleven test sites with 97
 * to 450 rules (PHP 8.4). What plugins have registered is in memory anyway. To look it up in the
 * stored list took 0.02 to 0.3 ms on the same sites.
 *
 * @param string[] $rules A list of rules, with the patterns as keys.
 * @return string[] The missing patterns, or the part of them that is known without a rebuild.
 */
function missing_rules( $rules ) {
	global $wp_rewrite;

	$rules = (array) $rules;
	$parts = array();

	// From add_rewrite_rule(), and the archives of post types: whole patterns.
	$missing = array_keys( array_diff_key( $wp_rewrite->extra_rules_top + $wp_rewrite->extra_rules, $rules ) );

	// From register_post_type(), register_taxonomy() and add_permastruct(): the start of a pattern.
	$permastructs = array_diff_key( $wp_rewrite->extra_permastructs, get_taxonomies( array( '_builtin' => true ) ) );
	foreach ( $permastructs as $permastruct ) {
		$pattern = str_replace( $wp_rewrite->rewritecode, $wp_rewrite->rewritereplace, $permastruct['struct'] ?? '' );
		$parts[] = "\n/" . ltrim( $pattern, '/' );
	}

	// From add_rewrite_endpoint(): the end of a pattern.
	foreach ( (array) $wp_rewrite->endpoints as $endpoint ) {
		$parts[] = "/{$endpoint[1]}(/(.*))?/?$\n";
	}

	// From add_feed(): the names in the group of feeds. More may follow there, from other page views.
	if ( $wp_rewrite->feeds ) {
		$parts[] = implode( '|', (array) $wp_rewrite->feeds );
	}

	$patterns = "\n/" . implode( "\n/", array_keys( $rules ) ) . "\n";
	foreach ( array_unique( $parts ) as $part ) {
		if ( false === strpos( $patterns, $part ) ) {
			$missing[] = trim( $part, "\n/" );
		}
	}

	return $missing;
}

/**
 * Returns a short text that changes when the stored list changes.
 *
 * @param string[] $stored The stored list.
 * @return string
 */
function fingerprint( $stored ) {
	return md5( maybe_serialize( $stored ) );
}

/**
 * Reads what the last rebuild did.
 *
 * @param string[] $stored The stored list.
 * @return array
 */
function read_log( $stored ) {
	$log = wp_parse_args(
		get_option( OPTION, array() ),
		array(
			'tried'       => 0,       // Time of the last rebuild.
			'repaired'    => 0,       // Time of the last rebuild that brought rules back.
			'restored'    => array(), // The rules it brought back.
			'known'       => array(), // The rules that have had their rebuild.
			'fingerprint' => '',      // Fingerprint of the list after the last rebuild.
		)
	);

	if ( fingerprint( $stored ) !== $log['fingerprint'] ) {
		$log['known'] = array(); // Somebody else has changed the list since then.
	}

	return $log;
}

/**
 * Adds the test to Tools > Site Health.
 *
 * @param array $tests The tests of Site Health.
 * @return array
 */
function add_health_test( $tests ) {
	if ( $GLOBALS['wp_rewrite']->using_permalinks() ) {
		$tests['direct']['permalink_guard'] = array(
			'label' => __( 'Permalink rules', 'permalink-guard' ),
			'test'  => __NAMESPACE__ . '\health_test',
		);
	}

	return $tests;
}

/**
 * Tells Site Health which rules are missing, and when the list was last repaired.
 *
 * @return array
 */
function health_test() {
	$list    = list_to_check();
	$missing = $list ? missing_rules( $list ) : array();
	$log     = read_log( stored_list() );
	$lost    = array_diff( $missing, $log['known'] );
	$left    = array_intersect( $missing, $log['known'] );
	$text    = '<p>' . esc_html__( 'WordPress finds a page by looking its address up in a stored list of rules. When a rule is missing, every page behind it answers "not found".', 'permalink-guard' ) . '</p>';

	if ( $lost ) {
		$text .= rule_list( __( 'These rules are registered in the admin area, but they are not in the list. If page views register them as well, the next one puts them back, at the earliest ten minutes after the last rebuild. If not, only a visit to Settings > Permalinks does:', 'permalink-guard' ), $lost );
	}

	if ( $left ) {
		$text .= rule_list( __( 'These rules are registered, but a rebuild did not bring them back. A plugin or the theme leaves them out or changes them, so they are left alone:', 'permalink-guard' ), $left );
	}

	if ( $log['repaired'] ) {
		$text .= rule_list(
			sprintf(
				/* translators: %s: Date and time. */
				__( 'The list was last repaired on %s. These rules had been missing:', 'permalink-guard' ),
				wp_date( get_option( 'date_format' ) . ' ' . get_option( 'time_format' ), $log['repaired'] )
			),
			$log['restored']
		);
	}

	return array(
		'label'       => $lost ? __( 'Permalink rules are missing', 'permalink-guard' ) : __( 'The permalink rules are in order', 'permalink-guard' ),
		'status'      => $lost ? 'recommended' : 'good',
		'badge'       => array(
			'label' => __( 'Permalinks', 'permalink-guard' ),
			'color' => 'blue',
		),
		'description' => $text,
		'actions'     => '',
		'test'        => 'permalink_guard',
	);
}

/**
 * Formats a sentence with a list of rules below it.
 *
 * @param string   $sentence Plain text.
 * @param string[] $rules    Result of missing_rules().
 * @return string HTML.
 */
function rule_list( $sentence, $rules ) {
	$items = '';
	foreach ( $rules as $rule ) {
		$items .= '<li><code>' . esc_html( $rule ) . '</code></li>';
	}

	return '<p>' . esc_html( $sentence ) . '</p><ul>' . $items . '</ul>';
}
