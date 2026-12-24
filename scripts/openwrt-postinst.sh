#!/bin/sh
mkdir -p /etc/forwardx/agent /var/lib/forwardx-agent /var/log/forwardx-agent /run/forwardx-agent
chmod 700 /etc/forwardx/agent /var/lib/forwardx-agent /var/log/forwardx-agent 2>/dev/null || true
exit 0
