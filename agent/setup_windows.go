package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"runtime"
	"strings"
	"time"
)

// Called by the local configuration tool before any installation identity,
// service state or logging is initialized. Secrets only travel over pipes.
type windowsSetupRequest struct {
	Action         string
	PanelURL       string
	ProxyURL       string
	DiscoveryKey   string
	RegistrationID string
}

type windowsSetupReply struct {
	Code         string `json:"code"`
	Token        string `json:"token,omitempty"`
	AgentVersion string `json:"agentVersion,omitempty"`
	Tag          string `json:"tag,omitempty"`
}

func init() {
	platformSetup = func() {
		req := windowsSetupRequest{}
		reply := windowsSetupReply{Code: "input"}
		if json.NewDecoder(io.LimitReader(os.Stdin, 32768)).Decode(&req) == nil {
			reply = windowsSetup(req)
		}
		_ = json.NewEncoder(os.Stdout).Encode(reply)
	}
}

func windowsSetup(req windowsSetupRequest) windowsSetupReply {
	reply := func(code string) windowsSetupReply { return windowsSetupReply{Code: code} }
	proxy, err := parseAgentProxy(req.ProxyURL)
	if err != nil {
		return reply("proxy")
	}
	transport := newAgentHTTPTransport(true)
	if proxy != nil {
		transport.Proxy = http.ProxyURL(proxy)
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if req.Action == "updates" {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		return latestWindowsBundle(ctx, client, runtime.GOARCH)
	}
	panel := strings.TrimRight(strings.TrimSpace(req.PanelURL), "/")
	u, err := url.Parse(panel)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.ContainsAny(panel, "\\#") ||
		(u.Scheme != "https" && !(u.Scheme == "http" && (strings.EqualFold(u.Hostname(), "localhost") || net.ParseIP(u.Hostname()).IsLoopback()))) {
		return reply("url")
	}
	switch req.Action {
	case "validate":
		return reply("ok")
	case "probe":
		if _, err := fetchAgentAuthChallenges(context.Background(), client, panel); err != nil {
			return reply("unreachable")
		}
		return reply("ok")
	case "discover":
		hexID := regexp.MustCompile("^[a-f0-9]{64}$")
		if !hexID.MatchString(req.DiscoveryKey) || !hexID.MatchString(req.RegistrationID) {
			return reply("key")
		}
		hostname, _ := os.Hostname()
		raw, _ := json.Marshal(map[string]string{"hostname": hostname, "registrationId": req.RegistrationID})
		request, err := http.NewRequest(http.MethodPost, panel+"/api/agent/discover", bytes.NewReader(raw))
		if err != nil {
			return reply("url")
		}
		request.Header.Set("Authorization", "Bearer "+req.DiscoveryKey)
		request.Header.Set("Content-Type", "application/json")
		response, err := client.Do(request)
		if err != nil {
			return reply("unreachable")
		}
		defer response.Body.Close()
		if response.StatusCode == 401 || response.StatusCode == 403 {
			return reply("key")
		}
		if response.StatusCode != 200 {
			return reply("discover")
		}
		var result struct{ Token string }
		if json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&result) != nil || !regexp.MustCompile("^[a-zA-Z0-9_-]{16,256}$").MatchString(result.Token) {
			return reply("discover")
		}
		return windowsSetupReply{Code: "ok", Token: result.Token}
	default:
		return reply("input")
	}
}

// The GitHub tag names the panel. Only a published, architecture-matched
// bundle with an Agent version from that exact tag is a download candidate.
func latestWindowsBundle(ctx context.Context, client *http.Client, arch string) windowsSetupReply {
	const repo = "poouo/Forwardx"
	get := func(endpoint string, limit int64) []byte {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return nil
		}
		req.Header.Set("User-Agent", "ForwardX-Windows-Config")
		res, err := client.Do(req)
		if err != nil {
			return nil
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return nil
		}
		raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
		if err != nil || int64(len(raw)) > limit {
			return nil
		}
		return raw
	}
	var releases []struct {
		Tag        string `json:"tag_name"`
		Draft      bool
		Prerelease bool
		Assets     []struct {
			Name, State string
			Size        int64
		}
	}
	raw := get("https://api.github.com/repos/"+repo+"/releases?per_page=8", 4<<20)
	if json.Unmarshal(raw, &releases) != nil {
		return windowsSetupReply{Code: "github"}
	}
	tag := regexp.MustCompile(`^v?[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$`)
	version := regexp.MustCompile(`(?m)^\s*export\s+const\s+AGENT_VERSION\s*=\s*["']v?([0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9})["']`)
	for _, r := range releases {
		if r.Draft || r.Prerelease || !tag.MatchString(r.Tag) {
			continue
		}
		bundle, checksums := false, false
		for _, a := range r.Assets {
			if a.State != "uploaded" || a.Size <= 0 {
				continue
			}
			switch a.Name {
			case "forwardx-agent-bundle-windows-" + arch + ".zip":
				bundle = true
			case "SHA256SUMS.windows":
				checksums = true
			}
		}
		if !bundle || !checksums {
			continue
		}
		source := get("https://raw.githubusercontent.com/"+repo+"/"+r.Tag+"/shared/versions.ts", 128<<10)
		match := version.FindSubmatch(source)
		if match == nil {
			return windowsSetupReply{Code: "github"}
		}
		return windowsSetupReply{Code: "ok", Tag: r.Tag, AgentVersion: string(match[1])}
	}
	return windowsSetupReply{Code: "no-bundle"}
}
