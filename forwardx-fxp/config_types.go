package main

type exitEndpoint struct {
	Host    string `json:"host"`
	Port    int    `json:"port"`
	UDPPort int    `json:"udpPort,omitempty"`
	Key     string `json:"key,omitempty"`
}

// udpTarget is deliberately configured on the exit runtime. UDP direct packets
// never carry a destination, so a valid tunnel key cannot be used as an
// arbitrary UDP relay.
type udpTarget struct {
	RuleID     int    `json:"ruleId"`
	TargetIP   string `json:"targetIp"`
	TargetPort int    `json:"targetPort"`
}

type config struct {
	InstallationID           string `json:"installationId,omitempty"`
	ControlSocket            string `json:"controlSocket,omitempty"`
	udpTargetsLive           *liveUDPTargets
	Role                     string         `json:"role"`
	Reverse                  bool           `json:"reverse,omitempty"`
	TransportVersion         string         `json:"transportVersion,omitempty"`
	V3Transport              string         `json:"v3Transport,omitempty"`
	V3Host                   string         `json:"v3Host,omitempty"`
	V3Path                   string         `json:"v3Path,omitempty"`
	V3UserAgent              string         `json:"v3UserAgent,omitempty"`
	V3ServerName             string         `json:"v3ServerName,omitempty"`
	V3Multiplex              *bool          `json:"v3Multiplex,omitempty"`
	Entries                  []config       `json:"entries,omitempty"`
	TunnelID                 int            `json:"tunnelId"`
	RuleID                   int            `json:"ruleId"`
	ListenPort               int            `json:"listenPort"`
	UDPListenPort            int            `json:"udpListenPort,omitempty"`
	ListenHost               string         `json:"listenHost,omitempty"`
	Protocol                 string         `json:"protocol"`
	ExitHost                 string         `json:"exitHost"`
	ExitPort                 int            `json:"exitPort"`
	UDPExitPort              int            `json:"udpExitPort,omitempty"`
	Exits                    []exitEndpoint `json:"exits,omitempty"`
	ExitStrategy             string         `json:"exitStrategy,omitempty"`
	TargetIP                 string         `json:"targetIp"`
	TargetPort               int            `json:"targetPort"`
	UDPTargets               []udpTarget    `json:"udpTargets,omitempty"`
	Key                      string         `json:"key"`
	LimitIn                  int64          `json:"limitIn"`
	LimitOut                 int64          `json:"limitOut"`
	MaxConnections           int            `json:"maxConnections"`
	MaxIPs                   int            `json:"maxIPs"`
	AccessScope              string         `json:"accessScope"`
	BlockHTTP                bool           `json:"blockHttp"`
	BlockSocks               bool           `json:"blockSocks"`
	BlockTLS                 bool           `json:"blockTls"`
	ProxyProtocolReceive     bool           `json:"proxyProtocolReceive"`
	ProxyProtocolSend        bool           `json:"proxyProtocolSend"`
	ProxyProtocolExitReceive bool           `json:"proxyProtocolExitReceive"`
	ProxyProtocolExitSend    bool           `json:"proxyProtocolExitSend"`
	ProxyProtocolVersion     int            `json:"proxyProtocolVersion"`
	TCPFastOpen              bool           `json:"tcpFastOpen"`
	PanelURL                 string         `json:"panelUrl"`
	Token                    string         `json:"token"`
	RelayExitHost            string         `json:"relayExitHost,omitempty"`
	RelayExitPort            int            `json:"relayExitPort,omitempty"`
	UDPRelayExitPort         int            `json:"udpRelayExitPort,omitempty"`
	RelayKey                 string         `json:"relayKey,omitempty"`
	DNSGeneration            int            `json:"dnsGeneration,omitempty"`
	// Reverse tunnels let the private-side Agent dial the public entry. The
	// control listener is separate from per-rule listeners so one entry can
	// serve multiple rules without exposing the private host.
	ReverseConnectHost string `json:"reverseConnectHost,omitempty"`
	ReverseListenPort  int    `json:"reverseListenPort,omitempty"`
	ReverseConnectPort int    `json:"reverseConnectPort,omitempty"`
}
