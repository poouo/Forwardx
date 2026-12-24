#!/bin/sh
# LuCI caches the menu tree and compiled Lua modules under /tmp. Drop those
# generated caches so the newly installed controller appears on the next page
# load. This does not reload networking, firewall, ubus, or uhttpd.
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
# Legacy LuCI caches the controller by hex-encoded module name. BusyBox
# find may not support -delete, leaving the old index() in memory on disk.
rm -f /tmp/luci-modulecache/6C7563692E636F6E74726F6C6C65722E666F727761726478 \
      /tmp/luci-modulecache/6c7563692e636f6e74726f6c6c65722e666f727761726478
rm -f /tmp/luci-indexcache /tmp/luci-indexcache.*
exit 0
