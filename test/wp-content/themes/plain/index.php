<?php
echo is_404() ? 'nothing found' : 'page: ' . esc_html( get_the_title() );
