<?php
/**
 * Plugin Name: Library
 * Description: Registers a rewrite rule, an endpoint, a feed and a taxonomy.
 */

add_action(
	'init',
	function () {
		add_rewrite_rule( '^library/(?<shelf>[a-z]+)\.xml$', 'index.php?library=1', 'top' );
		add_rewrite_endpoint( 'print', EP_PAGES );
		add_rewrite_endpoint( 'print', EP_PAGES ); // Twice, as some plugins do it.
		add_feed( 'podcast', '__return_null' );
		register_taxonomy(
			'topic',
			'post',
			array(
				'label'  => 'Topics',
				'public' => true,
			)
		);
	}
);

add_filter(
	'query_vars',
	function ( $vars ) {
		$vars[] = 'library';
		return $vars;
	}
);

add_action(
	'template_redirect',
	function () {
		if ( get_query_var( 'library' ) ) {
			exit( 'the library' );
		}
	},
	0
);
