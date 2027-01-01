<?php
/**
 * Deletes the only option of the plugin, on a network on every site.
 *
 * @package Permalink_Guard
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;

if ( is_multisite() ) {
	$permalink_guard_sites = get_sites(
		array(
			'fields' => 'ids',
			'number' => 0,
		)
	);
	foreach ( $permalink_guard_sites as $permalink_guard_site ) {
		delete_blog_option( $permalink_guard_site, 'permalink_guard' );
	}
} else {
	delete_option( 'permalink_guard' );
}
