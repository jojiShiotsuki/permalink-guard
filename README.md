# Permalink Guard

When rewrite rules of plugins or the theme are missing from the list that WordPress has stored, this WordPress plugin puts them back on the first page view. That view already works.

## What broke

On January 1, 2027, every page of a custom post type on a client's site answered "not found", and so did the sitemap of the SEO plugin. The pages were still there: `/?resource=slug` worked. WordPress looks pretty addresses up in a stored list of rules, and of 156 rules only its own 98 were left.

The site had updated itself to WordPress 7.2 on December 11, 2026. An update that changes the database [sets the option `db_upgraded`](https://github.com/WordPress/WordPress/blob/7.2/wp-admin/includes/upgrade.php#L900), and the next request that loads `wp-admin/admin.php` [rebuilds the list and clears the option](https://github.com/WordPress/WordPress/blob/7.2/wp-admin/admin.php#L39-L42). Since WP-CLI 3.0.0 of December 1, 2026, that request can be a command, because `plugin` and `theme` commands [load that file](https://github.com/wp-cli/wp-cli/blob/v3.0.1/php/WP_CLI/Context/Admin.php#L224-L240) [by default](https://github.com/wp-cli/wp-cli/pull/6255). A command like `wp plugin list --skip-plugins --skip-themes` then rebuilds the list with neither the plugins nor the theme loaded. Their rules are gone until somebody opens Settings > Permalinks.

Who or what ran a command like this one on that server is not known. WP-CLI fixed it on December 19, 2026 ([pull request 6529](https://github.com/wp-cli/wp-cli/pull/6529), [commit 2b6eff4a](https://github.com/wp-cli/wp-cli/commit/2b6eff4ab881dd3133f338baf23b4f4ee39fdd71)). On January 1, 2027, the newest release is still [3.0.1](https://github.com/wp-cli/wp-cli/releases/tag/v3.0.1) of December 1, without the fix. On a test site with 146 rules the command leaves 97 with WP-CLI 3.0.1, and all 146 with 2.12.0 or with the nightly build that has the fix.

## What the plugin does

Right before WordPress looks an address up, the plugin checks that everything registered in this request is in the stored list: post types, taxonomies, endpoints, feeds and the rules from `add_rewrite_rule()`. On a healthy site that is all. It took 0.02 to 0.3 ms on seven test sites with 97 to 564 rules (PHP 8.4), without a query or a write.

If rules are missing, the plugin calls `flush_rewrite_rules( false )`, at most once in ten minutes. It acts only on page views of the site itself, never in WP-CLI, AJAX, recovery mode or a theme preview, because plugins or the theme may not be loaded there. A rule that a filter leaves out on purpose costs one rebuild and then one query per view. It is left alone until the list changes.

Tools > Site Health shows what is missing and what the last repair brought back. There are no settings.

## Install

Choose Code > Download ZIP, upload the file in WordPress under Plugins > Add Plugin and activate it. Or copy `permalink-guard.php` to `wp-content/mu-plugins`. It needs WordPress 6.4 and PHP 7.4 or newer.

## Test

`npm install`, then `npm test`. This needs Node 24.18 or newer and about a minute, the first time more because of the downloads. WordPress runs in memory with [WordPress Playground](https://github.com/WordPress/wordpress-playground). Its own update routine and the real WP-CLI 3.0.1 do the damage. Without the plugin the addresses stay dead. With it the first view works.

## Limits and alternatives

- WP-CLI 3.0.2, for which the fix is planned, takes this cause away. Others stay, such as `wp rewrite flush --skip-plugins`.
- Rules that exist only in a filter like `rewrite_rules_array` are not noticed on their own. They come back with the others.
- If a site loads different plugins for different addresses, a list repaired by one view can lack rules of another.
- A page cache can go on sending a "not found" answer that it has stored.

I found no plugin that does exactly this. [Rewrite Rules Inspector](https://wordpress.org/plugins/rewrite-rules-inspector/) marks missing rules in the admin area, with a button to rebuild the list. [Permalink Keeper](https://wordpress.org/plugins/permalink-keeper/) rebuilds the list on a timer, needed or not. [WooCommerce](https://github.com/woocommerce/woocommerce/blob/trunk/plugins/woocommerce/src/Blocks/Domain/Services/CheckoutLink.php) and [bbPress](https://github.com/bbpress/bbPress/blob/trunk/src/includes/core/functions.php) look for rules of their own on every request and have the whole list rebuilt if one is gone, so a site with one of them repairs itself.

GPL-2.0-or-later. Written by [Joji Shiotsuki](https://jojishiotsuki.com).
