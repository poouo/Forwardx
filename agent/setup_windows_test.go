package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWindowsSetupValidation(t *testing.T) {
	for _, tc := range []struct{ panel, proxy, want string }{
		{"https://panel.example/base", "socks5h://127.0.0.1:1080", "ok"},
		{"http://[::1]:8080", "", "ok"},
		{"http://panel.example", "", "url"},
		{"https://user@panel.example", "", "url"},
		{"https://panel.example?x", "", "url"},
		{"https://panel.example#y", "", "url"},
		{"https://panel.example", "http://localhost", "proxy"},
		{"https://panel.example", "file:///abc", "proxy"},
	} {
		if got := windowsSetup(windowsSetupRequest{Action: "validate", PanelURL: tc.panel, ProxyURL: tc.proxy}); got.Code != tc.want {
			t.Errorf("%q %q: got %q want %q", tc.panel, tc.proxy, got.Code, tc.want)
		}
	}
}

func TestWindowsSetupProbeAndDiscover(t *testing.T) {
	key, id := strings.Repeat("a", 64), strings.Repeat("1", 64)
	panel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/agent/auth-challenge":
			if r.Method != "GET" || r.Header.Get("Authorization") != "" || strings.Contains(r.RequestURI, key) {
				t.Error("probe sent credentials or used wrong method")
			}
			w.Header().Set(agentAuthCapabilityHeader, agentAuthChallengeCapability)
			fmt.Fprintf(w, `{"v":2,"challenges":[%q]}`, base64.RawURLEncoding.EncodeToString(make([]byte, 64)))
		case "/api/agent/discover":
			var body map[string]string
			if r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+key ||
				json.NewDecoder(r.Body).Decode(&body) != nil || body["registrationId"] != id {
				t.Error("malformed registration")
			}
			io.WriteString(w, `{"token":"fixture-1234567890"}`)
		case "/redirect/api/agent/discover":
			http.Redirect(w, r, "/api/agent/discover", http.StatusTemporaryRedirect)
		default:
			t.Error("unexpected endpoint")
		}
	}))
	defer panel.Close()
	req := windowsSetupRequest{Action: "probe", PanelURL: panel.URL, DiscoveryKey: key, RegistrationID: id}
	if result := windowsSetup(req); result.Code != "ok" || result.Token != "" {
		t.Fatal("probe failed")
	}
	req.Action = "discover"
	if result := windowsSetup(req); result.Code != "ok" || result.Token != "fixture-1234567890" {
		t.Fatal("discovery failed")
	}
	req.PanelURL += "/redirect"
	if result := windowsSetup(req); result.Code != "discover" || result.Token != "" {
		t.Fatal("unexpected redirect")
	}
}

type windowsReleaseTransport func(*http.Request) (*http.Response, error)

func (f windowsReleaseTransport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestWindowsBundleReleaseSelection(t *testing.T) {
	const sums = `{"name":"SHA256SUMS.windows","size":42,"state":"uploaded"}`
	const zip = `{"name":"forwardx-agent-bundle-windows-arm64.zip","size":1234,"state":"uploaded"}`
	files := "[" + sums + "," + zip + "]"
	releases := `[
        {"tag_name":"v2.3.318","prerelease":true,"assets":` + files + `},
        {"tag_name":"v2.3.317","draft":true,"assets":` + files + `},
        {"tag_name":"../bad","assets":` + files + `},
        {"tag_name":"v2.3.316","assets":[` + zip + `]},
        {"tag_name":"v2.3.315","assets":` + strings.Replace(files, "1234", "0", 1) + `},
        {"tag_name":"v2.3.314","assets":` + strings.Replace(files, "uploaded", "starter", 1) + `},
        {"tag_name":"v2.3.313","assets":` + files + `}
    ]`
	source := `export const PANEL_VERSION = "2.3.313";
export const AGENT_VERSION = "2.2.230";`
	client := &http.Client{Transport: windowsReleaseTransport(func(req *http.Request) (*http.Response, error) {
		if req.Method != "GET" || req.Body != nil || req.Header.Get("Authorization") != "" {
			t.Fatal("unexpected GitHub request")
		}
		var body string
		switch req.URL.String() {
		case "https://api.github.com/repos/poouo/Forwardx/releases?per_page=8":
			body = releases
		case "https://raw.githubusercontent.com/poouo/Forwardx/v2.3.313/shared/versions.ts":
			body = source
		default:
			t.Fatalf("unexpected URL %v", req.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	check := func(arch string) windowsSetupReply { return latestWindowsBundle(context.Background(), client, arch) }
	if got := check("arm64"); got.Code != "ok" || got.Tag != "v2.3.313" || got.AgentVersion != "2.2.230" {
		t.Fatalf("wrong release: %+v", got)
	}
	if got := check("amd64"); got.Code != "no-bundle" {
		t.Fatal("wrong architecture")
	}
	source = `export const PANEL_VERSION="2.3.313"`
	if got := check("arm64"); got.Code != "github" {
		t.Fatal("missing agent version")
	}
	releases = "unavailable"
	if got := check("arm64"); got.Code != "github" {
		t.Fatal("invalid response")
	}
}
