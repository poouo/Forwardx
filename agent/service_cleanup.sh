# BEGIN ForwardX service cleanup (agent/service_cleanup.sh)
# POSIX sh. Keep changes pending across calls, then reload once per batch.
fx_reload=0
fwx_cleanup_services() {
  fx_mode=$1
  shift
  fx_systemd=0
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then fx_systemd=1; fi
  for fx_name do
    case "$fx_name" in ''|-*|.|..|*[!a-zA-Z0-9_.@-]*) return 1 ;; esac
    fx_unit=$fx_name.service
    fx_script=/etc/init.d/$fx_name
    if [ ! -e "$fx_script" ] && [ ! -L "$fx_script" ]; then fx_script=/etc/rc.d/init.d/$fx_name; fi
    fx_native=0
    fx_template=$fx_unit
    case "$fx_name" in *@*) fx_template=${fx_name%%@*}@.service ;; esac
    for fx_dir in /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
      if [ -f "$fx_dir/$fx_unit" ] || [ -f "$fx_dir/$fx_template" ]; then fx_native=1; break; fi
    done
    if [ "$fx_systemd" = 1 ] && { [ "$fx_native" = 1 ] || [ -d "/sys/fs/cgroup/system.slice/$fx_unit" ] || [ -L "/run/systemd/units/invocation:$fx_unit" ] || [ -f "/run/systemd/generator.late/$fx_unit" ]; }; then
      if ! systemctl stop "$fx_unit" 2>/dev/null && systemctl is-active --quiet "$fx_unit" 2>/dev/null; then return 1; fi
      if [ "$fx_mode" = remove ]; then systemctl reset-failed "$fx_unit" 2>/dev/null || true; fi
    elif [ -x "$fx_script" ]; then
      if command -v rc-service >/dev/null 2>&1; then rc-service "$fx_name" stop 2>/dev/null || true
      else "$fx_script" stop 2>/dev/null || true; fi
    fi

    # Disable once, including instances. Old systemctl may leave dangling links.
    fx_disabled=0
    for fx_dir in /etc/systemd/system /run/systemd/system; do
      for fx_link in "$fx_dir"/*.wants/"$fx_unit" "$fx_dir"/*.requires/"$fx_unit" "$fx_dir"/*.upholds/"$fx_unit"; do
        [ -L "$fx_link" ] || continue
        if [ "$fx_systemd" = 1 ] && [ "$fx_native" = 1 ] && [ ! -e "$fx_script" ] && [ ! -L "$fx_script" ] && [ "$fx_disabled" = 0 ]; then
          SYSTEMCTL_SKIP_SYSV=1 systemctl disable --no-reload "$fx_unit" 2>/dev/null || true
          fx_disabled=1
        fi
        if [ -L "$fx_link" ]; then rm -f "$fx_link" || return 1; fi
        fx_reload=1
      done
    done
    for fx_link in /etc/runlevels/*/"$fx_name"; do
      [ -L "$fx_link" ] || continue
      fx_level=${fx_link%/*}
      if [ "$fx_mode" = stop ] && [ "${fx_level##*/}" != default ]; then continue; fi
      if command -v rc-update >/dev/null 2>&1; then rc-update del "$fx_name" "${fx_level##*/}" >/dev/null 2>&1 || true; fi
      if [ -L "$fx_link" ]; then rm -f "$fx_link" || return 1; fi
    done
    [ "$fx_mode" = remove ] || continue

    # Remove only this service's S/K symlinks. update-rc.d and chkconfig can
    # invoke systemctl even on empty removals or recreate disabled K links.
    for fx_link in /etc/rc?.d/[SK][0-9][0-9]"$fx_name" /etc/rc.d/rc?.d/[SK][0-9][0-9]"$fx_name" /etc/rc.d/[SK][0-9][0-9]"$fx_name"; do
      [ -L "$fx_link" ] || continue
      rm -f "$fx_link" || return 1
      fx_reload=1
    done
    for fx_file in "/etc/systemd/system/$fx_unit" "$fx_script"; do
      if [ -f "$fx_file" ] || [ -L "$fx_file" ]; then rm -f "$fx_file" || return 1; fx_reload=1; fi
    done
    for fx_file in "/var/lib/forwardx-agent/service_$fx_name.signature" "/var/log/forwardx-agent/$fx_name.log"; do
      if [ -f "$fx_file" ] || [ -L "$fx_file" ]; then rm -f "$fx_file" || return 1; fi
    done
  done
  return 0
}

fwx_flush_services() {
  if [ "${fx_reload:-0}" = 1 ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload || return 1
  fi
  fx_reload=0
}
# END ForwardX service cleanup
