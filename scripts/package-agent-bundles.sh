#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT_DIR"
OUT_DIR="$ROOT_DIR/dist/agent"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

fetch_pinned() {
  local url="$1" digest="$2" dest="$3"
  curl -fLsS --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 180 --retry 3 "$url" -o "$dest"
  printf '%s  %s\n' "$digest" "$dest" | sha256sum -c -
}

JQ_RELEASE=jq-1.8.2
REALM_RELEASE=v2.9.4
node --import tsx --input-type=module -e '
import { generateInstallScript } from "./server/agentInstallScripts.ts";
process.stdout.write(generateInstallScript("", { localBundle: true }));
' > "$WORK/agent-setup.sh"
{
  printf '#!/bin/bash\n'
  cat scripts/agent-proxy.sh scripts/agent-discovery.sh
} > "$WORK/discovery.sh"
curl -fLsS --connect-timeout 15 --max-time 90 --retry 3 "https://raw.githubusercontent.com/jqlang/jq/$JQ_RELEASE/COPYING" -o "$WORK/JQ_LICENSE.txt"
curl -fLsS --connect-timeout 15 --max-time 90 --retry 3 "https://raw.githubusercontent.com/zhboner/realm/$REALM_RELEASE/LICENSE" -o "$WORK/REALM_LICENSE.txt"

for arch in amd64 arm64; do
  case "$arch" in
    amd64)
      realm_arch=x86_64
      realm_sha=a19b86c4ae4642d5864821b41d23633c0c91df279a88496c05834dc584169175
      jq_sha=b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f
      ;;
    arm64)
      realm_arch=aarch64
      realm_sha=0195e77ca99713166e25ff85fefe042049c79fdaddf500e8ffd9ba77494a029c
      jq_sha=8b85c817833814ddca00a144c33705546355afccf0cf39b188f3cdb48b852309
      ;;
  esac
  name="forwardx-agent-bundle-linux-$arch"
  bundle="$WORK/$name"
  mkdir -p "$bundle/bin" "$bundle/tools"
  install -m 0755 scripts/agent-bundle-install.sh "$bundle/install.sh"
  install -m 0755 "$WORK/agent-setup.sh" "$WORK/discovery.sh" "$bundle/"
  for program in forwardx-agent forwardx-fxp forwardx-runtime; do
    install -m 0755 "$OUT_DIR/$program-linux-$arch" "$bundle/bin/"
  done
  fetch_pinned "https://github.com/jqlang/jq/releases/download/$JQ_RELEASE/jq-linux-$arch" "$jq_sha" "$bundle/tools/jq"
  fetch_pinned "https://github.com/zhboner/realm/releases/download/$REALM_RELEASE/realm-$realm_arch-unknown-linux-musl.tar.gz" "$realm_sha" "$WORK/realm-$arch.tar.gz"
  tar -xOzf "$WORK/realm-$arch.tar.gz" realm > "$bundle/bin/realm"
  chmod 0755 "$bundle/tools/jq" "$bundle/bin/realm"
  test -s "$bundle/bin/realm"
  cp LICENSE THIRD_PARTY_NOTICES.md "$WORK/JQ_LICENSE.txt" "$WORK/REALM_LICENSE.txt" "$OUT_DIR/RUNTIME_BUILD.txt" "$OUT_DIR/RUNTIME_LICENSE.txt" "$bundle/"
  cp docs/guide/agent.md "$bundle/README.md"
  printf '%s\n' "$arch" > "$bundle/ARCH"
  bash -n "$bundle/install.sh"
  bash -n "$bundle/agent-setup.sh"
  bash -n "$bundle/discovery.sh"
  (cd "$bundle" && sha256sum ARCH *.sh *.md *.txt LICENSE bin/* tools/* > SHA256SUMS && sha256sum --quiet -c SHA256SUMS)
  (
    cd "$WORK"
    tar -cf "$name.tar" --no-recursion --mode=0755 "$name" "$name/bin" "$name/tools" "$name"/*.sh "$name"/bin/* "$name"/tools/*
    tar -rf "$name.tar" --mode=0644 "$name/ARCH" "$name/LICENSE" "$name/SHA256SUMS" "$name"/*.md "$name"/*.txt
    gzip "$name.tar"
  )
done
for arch in amd64 arm64; do
  mv -f "$WORK/forwardx-agent-bundle-linux-$arch.tar.gz" "$OUT_DIR/"
done
(cd "$OUT_DIR" && sha256sum forwardx-agent-bundle-linux-{amd64,arm64}.tar.gz > SHA256SUMS.agent-bundles)
