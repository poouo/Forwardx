module github.com/poouo/Forwardx/agent

go 1.23.1

replace github.com/poouo/Forwardx/shared/protocolguard => ../shared/protocolguard

require (
	github.com/go-gost/relay v0.5.0
	github.com/poouo/Forwardx/shared/protocolguard v0.0.0
	github.com/xtaci/smux v1.5.31
	golang.org/x/net v0.39.0
	golang.org/x/sys v0.32.0
	golang.org/x/text v0.24.0
	golang.org/x/time v0.7.0
	golang.zx2c4.com/wireguard v0.0.0-20250521234502-f333402bd9cb
	gvisor.dev/gvisor v0.0.0-20250503011706-39ed1f5ac29c
)

require (
	github.com/google/btree v1.1.2 // indirect
	golang.org/x/crypto v0.37.0 // indirect
	golang.zx2c4.com/wintun v0.0.0-20230126152724-0fa3db229ce2 // indirect
)
