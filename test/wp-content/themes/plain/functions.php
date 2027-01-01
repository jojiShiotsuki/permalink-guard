<?php
add_action(
	'init',
	function () {
		register_post_type(
			'resource',
			array(
				'label'  => 'Resources',
				'public' => true,
			)
		);
	}
);
