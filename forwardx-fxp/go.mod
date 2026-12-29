module github.com/poouo/Forwardx/forwardx-fxp

go 1.22

replace github.com/poouo/Forwardx/shared/protocolguard => ../shared/protocolguard

require (
	github.com/poouo/Forwardx/shared/protocolguard v0.0.0
	github.com/klauspost/reedsolomon v1.12.4
	golang.org/x/sys v0.24.0
	lukechampine.com/blake3 v1.4.1
)

require github.com/klauspost/cpuid/v2 v2.2.8 // indirect
