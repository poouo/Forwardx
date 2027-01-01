#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
mkdir -p /etc/forwardx/agent /var/lib/forwardx-agent /var/log/forwardx-agent /run/forwardx-agent
chmod 700 /etc/forwardx/agent /var/lib/forwardx-agent /var/log/forwardx-agent 2>/dev/null || true
# Repair missing rc.d links on upgrade without enabling a disabled Agent.
case "$(uci -q get forwardx.main.enabled)" in
    1|yes)
        /etc/init.d/forwardx-agent enable && /etc/init.d/forwardx-agent enabled || exit 1
        ;;
esac
exit 0
