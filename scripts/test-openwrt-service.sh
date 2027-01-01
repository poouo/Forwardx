#!/usr/bin/env bash
# Exercise the package scripts without touching the host's init system or network.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
cd "$work"
mkdir -p etc/init.d etc/forwardx/agent usr/local/bin tmp
for program in forwardx-agent forwardx-fxp forwardx-runtime; do
  printf '#!/bin/sh\necho "$@" >> started\n' > "usr/local/bin/$program"
  chmod +x "usr/local/bin/$program"
done

sandbox() {
  sed -e 's|/etc/|./etc/|g;s|/usr/local/bin/|./usr/local/bin/|g;s|/var/|./var/|g;s| /run/| ./run/|g;s|/tmp/|./tmp/|g' "$1"
}
sandbox "$root/scripts/openwrt-postinst.sh" > postinst
sandbox "$root/openwrt/files/etc/init.d/forwardx-agent" > service
printf '#!/bin/sh\necho "$1" >> init-actions\n' > etc/init.d/forwardx-agent
chmod +x etc/init.d/forwardx-agent
uci() {
  case "$1" in
    -q) cat enabled ;;
    set) local name="${2%%=*}"; printf '%s' "${2#*=}" > "${name##*.}" ;;
    commit) echo commit >> commits ;;
  esac
}
echo 1 > enabled
(IPKG_INSTROOT=staging; . ./postinst)
test ! -e init-actions
(. ./postinst)
test "$(cat init-actions)" = $'enable\nenabled'
echo 0 > enabled
(. ./postinst)
test "$(wc -l < init-actions)" -eq 2

. ./service
config_load() { :; }
config_get() {
  local setting="$4"
  if [ -f "$3" ]; then setting="$(cat "$3")"; fi
  printf -v "$1" '%s' "$setting"
}
logger() { echo "$*" >> log; }
procd_open_instance() { :; }
procd_close_instance() { :; }
procd_set_param() { echo "$*" >> instance; }
supported_architecture() { return 0; }
sleep() { echo "$1" >> delays; test "$(wc -l < delays)" -lt 9 || exit 99; }
curl() {
  echo request >> attempts
  while [ "$1" != -o ]; do shift; done
  case "$(cat network)" in
    retry)
      if [ "$(wc -l < attempts)" -eq 1 ]; then printf 000; return 6; fi
      if [ "$(wc -l < attempts)" -eq 2 ]; then printf 503; return 0; fi
      ;;
    offline) printf 000; return 6 ;;
    forbidden) printf 403; return 0 ;;
  esac
  printf '{"token":"%s"}' "$assigned" > "$2"
  printf 200
}

assigned="$(printf '%064d' 1)"
printf '%064d' 2 > enrollment_key
printf '%064d' 3 > etc/forwardx/agent/registration_id
echo https://panel.example.org > panel_url
echo retry > network
start_service
test ! -e instance
echo 1 > enabled
start_service
grep -q '^command ./etc/init.d/forwardx-agent run_agent$' instance
test ! -e attempts
(run_agent)
test "$(cat delays)" = $'5\n10'
test "$(wc -l < attempts)" -eq 3
grep -q "$assigned" "$CONFIG_JSON"
test ! -e var/run/forwardx-agent/last-error

# A normal reboot does not require a reachable panel or another flash commit.
echo offline > network
(run_agent)
test "$(wc -l < attempts)" -eq 3
test "$(wc -l < commits)" -eq 1
test "$(wc -l < started)" -eq 2
printf '%064d' 4 > enrollment_key
write_agent_config && exit 1 || test "$?" = 2
rm resolved_for
echo https://other.example.org > panel_url
write_agent_config && exit 1 || test "$?" = 2
echo https://panel.example.org > panel_url
write_agent_config
grep -q "$assigned" "$CONFIG_JSON"
echo forbidden > network
write_agent_config && exit 1 || test "$?" = 1
grep -q 'rejected the key' var/run/forwardx-agent/last-error

echo token > connection_mode
printf '%064d' 5 > token
(run_agent)
grep -q "$(cat token)" "$CONFIG_JSON"
test "$(wc -l < attempts)" -eq 7
echo "OpenWrt service tests passed"
