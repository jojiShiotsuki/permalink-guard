<?php
/**
 * Writes down every rebuild of the list, every hard flush, every write to the list, and every
 * query for the log of Permalink Guard.
 */

function spy( $event ) {
	file_put_contents( '/tmp/spy.txt', $event . "\n", FILE_APPEND );
}

add_action(
	'generate_rewrite_rules',
	function () {
		spy( 'rebuild' );
	}
);

add_filter(
	'flush_rewrite_rules_hard',
	function ( $hard ) {
		spy( 'hard flush' );
		return $hard;
	}
);

add_filter(
	'query',
	function ( $sql ) {
		if ( preg_match( '/^\s*(INSERT|UPDATE|DELETE).*\brewrite_rules\b/s', $sql ) ) {
			spy( 'write' );
		}
		if ( preg_match( '/\bpermalink_guard\b/', $sql ) ) {
			spy( 'log' );
		}
		return $sql;
	}
);

// Turns a page view into another kind of request.
switch ( $_GET['as'] ?? '' ) {
	case 'ajax':
		define( 'DOING_AJAX', true );
		break;
	case 'installing':
		wp_installing( true );
		break;
	case 'recovery-mode':
		define( 'WP_RECOVERY_MODE_SESSION_ID', 'test' );
		break;
}
