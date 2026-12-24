#!/bin/sh
case "$(uname -m 2>/dev/null)" in
    x86_64|amd64|aarch64|arm64) ;;
    *)
        echo "ForwardX Agent supports x86_64 and ARM64 only (detected: $(uname -m 2>/dev/null))" >&2
        exit 1
        ;;
esac
exit 0
