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
 * Rebuilds the stored list if rules got lost, at most once in ten minutes.
 */
function repair() {
	$stored = list_to_check();

	if ( ! $stored ) {
		return;
	}

	$registered = registered_rules();
	$missing    = missing_rules( $registered, $stored );

	if ( ! $missing ) {
		return;
	}

	$log = read_log();

	if ( ! is_loss( $missing, $stored, $log ) || time() - $log['tried'] < PAUSE ) {
		return;
	}

	// Saved before the rebuild, so that a rebuild that crashes is not repeated on every page view.
	$log['tried'] = time();
	if ( ! update_option( OPTION, $log, false ) ) {
		return;
	}

	// A list in which as many rules are missing as before is not saved. It may lack rules that other page views need.
	$keep_better = static function ( $rebuilt, $old ) use ( $registered, $missing ) {
		return count( missing_rules( $registered, $rebuilt ) ) < count( $missing ) ? $rebuilt : $old;
	};
	add_filter( 'pre_update_option_rewrite_rules', $keep_better, 10, 2 );
	flush_rewrite_rules( false );
	remove_filter( 'pre_update_option_rewrite_rules', $keep_better );

	$stored   = get_option( 'rewrite_rules' );
	$restored = array_diff( $missing, missing_rules( $registered, $stored ) );

	if ( $restored ) {
		$log['repaired'] = $log['tried'];
		$log['restored'] = array_values( $restored );
	}
	$log['known']       = array_values( array_unique( array_merge( $log['known'], $missing ) ) );
	$log['fingerprint'] = fingerprint( $stored );

	update_option( OPTION, $log, false );
}

/**
 * Returns the stored list, or an empty array if there is nothing to check.
 *
 * Plain permalinks need no list, and WordPress fills an empty one by itself. A list that was
 * built in this request is as complete as it can be. Building it also adds the rules of post
 * types and taxonomies to extra_rules_top, even those that a filter takes out afterwards.
 *
 * @return string[]
 */
function list_to_check() {
	$stored = get_option( 'rewrite_rules' );

	if ( ! $stored || ! $GLOBALS['wp_rewrite']->using_permalinks() || did_action( 'generate_rewrite_rules' ) ) {
		return array();
	}

	return $stored;
}

/**
 * Tells whether missing rules got lost, or are left out because a filter wants it so.
 *
 * Polylang, for example, can store the archive rules of a post type only with the language in
 * front. No rebuild brings the plain ones back, and trying would never end. So a missing rule
 * counts only if it was never missing before, or if somebody else has changed the list since
 * the last rebuild.
 *
 * @param string[] $missing Result of missing_rules().
 * @param string[] $stored  The stored list.
 * @param array    $log     Result of read_log().
 * @return bool
 */
function is_loss( $missing, $stored, $log ) {
	return array_diff( $missing, $log['known'] ) || ( $missing && fingerprint( $stored ) !== $log['fingerprint'] );
}

/**
 * Lists what is registered in this request, as pieces of text to find in the stored patterns.
 *
 * The complete check would be to build the whole list again and compare. That runs the rewrite
 * filters of every plugin on every page view, and took 0.3 to 10 ms on seven test sites with 97
 * to 564 rules (PHP 8.4). What plugins have registered is in memory anyway. To look it up in
 * the stored list took 0.02 to 0.3 ms on the same sites.
 *
 * @return string[]
 */
function registered_rules() {
	global $wp_rewrite;

	$rules = array();

	// From add_rewrite_rule(), and the archives of post types: a whole pattern.
	foreach ( array_keys( $wp_rewrite->extra_rules_top + $wp_rewrite->extra_rules ) as $pattern ) {
		$rules[] = "\n/$pattern\n";
	}

	// From register_post_type(), register_taxonomy() and add_permastruct(): the start of a pattern.
	$permastructs = array_diff_key( $wp_rewrite->extra_permastructs, get_taxonomies( array( '_builtin' => true ) ) );
	foreach ( $permastructs as $permastruct ) {
		$pattern = str_replace( $wp_rewrite->rewritecode, $wp_rewrite->rewritereplace, $permastruct['struct'] ?? '' );
		$rules[] = "\n/" . ltrim( $pattern, '/' );
	}

	// From add_rewrite_endpoint(): the end of a pattern.
	foreach ( $wp_rewrite->endpoints as $endpoint ) {
		$rules[] = "/{$endpoint[1]}(/(.*))?/?$\n";
	}

	// From add_feed(): the end of a pattern as well, with all feeds in one group.
	$rules[] = '(' . implode( '|', $wp_rewrite->feeds ) . ")/?$\n";

	return $rules;
}

/**
 * Returns the registered rules that are not in the stored list.
 *
 * @param string[] $registered Result of registered_rules().
 * @param string[] $stored     The stored list, with the patterns as keys.
 * @return string[]
 */
function missing_rules( $registered, $stored ) {
	$patterns = "\n/" . implode( "\n/", array_keys( (array) $stored ) ) . "\n";

	return array_filter(
		$registered,
		static function ( $rule ) use ( $patterns ) {
			return false === strpos( $patterns, $rule );
		}
	);
}

/**
 * Returns a short text that changes when the stored list changes.
 *
 * @param string[] $stored The stored list, with the queries as values.
 * @return string
 */
function fingerprint( $stored ) {
	return md5( implode( "\n", (array) $stored ) );
}

/**
 * Reads what the last rebuild did.
 *
 * @return array
 */
function read_log() {
	return wp_parse_args(
		get_option( OPTION, array() ),
		array(
			'tried'       => 0,       // Time of the last rebuild.
			'repaired'    => 0,       // Time of the last rebuild that brought rules back.
			'restored'    => array(), // The rules it brought back.
			'known'       => array(), // All rules that were missing before a rebuild.
			'fingerprint' => '',      // Fingerprint of the list after the last rebuild.
		)
	);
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
	$stored  = list_to_check();
	$log     = read_log();
	$missing = $stored ? missing_rules( registered_rules(), $stored ) : array();
	$loss    = is_loss( $missing, $stored, $log );
	$text    = '<p>' . esc_html__( 'WordPress finds a page by looking its address up in a stored list of rules. When a rule is missing, every page behind it answers "not found".', 'permalink-guard' ) . '</p>';

	if ( $loss ) {
		$text .= rule_list( __( 'These rules are registered but not in the list. The next page view puts them back, at the earliest ten minutes after the last rebuild:', 'permalink-guard' ), $missing );
	} elseif ( $missing ) {
		$text .= rule_list( __( 'These rules are registered, but a rebuild did not bring them back. A plugin or the theme leaves them out or changes them, so they are left alone:', 'permalink-guard' ), $missing );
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
		'label'       => $loss ? __( 'Permalink rules are missing', 'permalink-guard' ) : __( 'The permalink rules are in order', 'permalink-guard' ),
		'status'      => $loss ? 'recommended' : 'good',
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
 * @param string[] $rules    Rules in the form of registered_rules().
 * @return string HTML.
 */
function rule_list( $sentence, $rules ) {
	$items = '';
	foreach ( $rules as $rule ) {
		$items .= '<li><code>' . esc_html( trim( $rule ) ) . '</code></li>';
	}

	return '<p>' . esc_html( $sentence ) . '</p><ul>' . $items . '</ul>';
}
