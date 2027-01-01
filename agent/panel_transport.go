package main

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func post(cfg Config, path string, payload any, out any) error {
	return postWithClient(agentSyncHTTPClient, cfg, path, payload, out)
}

func postHeartbeat(cfg Config, path string, payload any, out any) error {
	return postHeartbeatWithClient(agentSyncHTTPClient, cfg, path, payload, out)
}

func postHeartbeatWithClient(client *http.Client, cfg Config, path string, payload any, out any) error {
	finish, ok := heartbeatRequests.tryStart(heartbeatRequestLaneFull)
	if !ok {
		return errHeartbeatRequestInFlight
	}
	return postHeartbeatAfterStart(client, cfg, path, payload, out, finish)
}

func postHeartbeatWithClientTracked(client *http.Client, cfg Config, path string, payload any, out any) (uint64, error) {
	finish, generation, ok := heartbeatRequests.tryStartTracked(heartbeatRequestLanePresence)
	if !ok {
		return generation, errHeartbeatRequestInFlight
	}
	return generation, postHeartbeatAfterStart(client, cfg, path, payload, out, finish)
}

func postHeartbeatWithClientIfGeneration(client *http.Client, cfg Config, path string, payload any, out any, expectedGeneration uint64) error {
	finish, err := heartbeatRequests.tryStartIfGeneration(heartbeatRequestLanePresence, expectedGeneration)
	if err != nil {
		return err
	}
	return postHeartbeatAfterStart(client, cfg, path, payload, out, finish)
}

func postHeartbeatAfterStart(client *http.Client, cfg Config, path string, payload any, out any, finish func(bool)) error {
	if path == "/api/agent/heartbeat" {
		if fields, ok := payload.(map[string]any); ok {
			fields["portAccessLimitsSupported"] = platformAgent == nil
			fields["ipAccessLimitsSupported"] = true
			fields["connectionLimitsSupported"] = true
			fields["ruleAccessLimitsSupported"] = true
			fields["chainExitPoolSupported"] = platformAgent == nil
			fields["trafficShutdownSupported"] = platformAgent == nil && trafficShutdownSupported()
		}
	}
	err := postWithClient(client, cfg, path, payload, out)
	finish(err == nil)
	return err
}

func postWithClient(client *http.Client, cfg Config, path string, payload any, out any) error {
	return postWithClientToPanelURL(client, cfg, currentPanelURL(cfg), path, payload, out)
}

func postToPanelURL(cfg Config, panelURL string, path string, payload any, out any) error {
	return postWithClientToPanelURL(agentSyncHTTPClient, cfg, panelURL, path, payload, out)
}

func postWithClientToPanelURL(client *http.Client, cfg Config, panelURL string, path string, payload any, out any) error {
	if path != "/api/agent/register" {
		if err := ensureAgentInstallationRegistered(cfg); err != nil {
			return err
		}
	}
	if agentSuperseded.Load() {
		return quietSupersededAgentResponse(out)
	}
	negotiationRetryUsed := false
	rejectionRetryUsed := false
	var err error
	for requestNumber := 0; requestNumber < 4; requestNumber++ {
		err = postOnceWithClientToPanelURL(client, cfg, panelURL, path, payload, out)
		if err == nil {
			return nil
		}
		if agentRequestResponseAuthenticated(err) {
			return err
		}
		attempt, hasAttempt := agentRequestAttemptFromError(err)
		if agentRequestAuthRejected(err) && hasAttempt && attempt.auth.version == "v2" && !rejectionRetryUsed {
			rejectionRetryUsed = true
			logf("retrying agent request after challenge rejection path=%s", path)
			continue
		}
		if !isClockSyncCandidateError(err) || (hasAttempt && attempt.auth.version == "v2") {
			return err
		}
		if hasAttempt && !attempt.auth.challengeKnownAtStart && agentAuthChallengeV2Known(panelURL) && !negotiationRetryUsed {
			negotiationRetryUsed = true
			logf("retrying agent request with challenge auth path=%s", path)
			continue
		}
		return err
	}
	return err
}

func postOnce(cfg Config, path string, payload any, out any) error {
	return postOnceWithClient(agentSyncHTTPClient, cfg, path, payload, out)
}

func postOnceWithClient(client *http.Client, cfg Config, path string, payload any, out any) error {
	return postOnceWithClientToPanelURL(client, cfg, currentPanelURL(cfg), path, payload, out)
}

func postOnceWithClientToPanelURL(client *http.Client, cfg Config, panelURL string, path string, payload any, out any) error {
	if agentSuperseded.Load() {
		return quietSupersededAgentResponse(out)
	}
	startedAt := time.Now()
	env, err := encrypt(map[string]any{
		"path":           path,
		"payload":        payload,
		"installationId": currentAgentInstallationID(),
	}, cfg.Token)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(env)
	panelURL = strings.TrimRight(strings.TrimSpace(panelURL), "/")
	if panelURL == "" {
		return fmt.Errorf("panel URL is empty")
	}
	req, err := http.NewRequest("POST", panelURL+"/api/sync", bytes.NewReader(body))
	if err != nil {
		return err
	}
	auth, err := newAgentRequestAuth(req.Context(), client, panelURL, cfg.Token, req.Method, req.URL.Path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+auth.proof)
	res, err := client.Do(req)
	if agentSuperseded.Load() {
		if res != nil {
			_ = res.Body.Close()
		}
		return quietSupersededAgentResponse(out)
	}
	if err != nil {
		if isTransientAgentCommError(err) {
			logAgentCommError("post:"+path, err)
		} else if shouldLogAgentReport("post-error:"+path, agentReportLogInterval) {
			logf("agent request failed path=%s duration=%s error=%v", path, time.Since(startedAt).Round(time.Millisecond), err)
		}
		return wrapAgentRequestAttemptError(err, auth, "", false)
	}
	defer res.Body.Close()
	observeAgentAuthCapability(panelURL, res.Header.Get(agentAuthCapabilityHeader))
	authResult := res.Header.Get(agentAuthResultHeader)
	const maxPanelResponseBytes = 16 * 1024 * 1024
	resBody, readErr := io.ReadAll(io.LimitReader(res.Body, maxPanelResponseBytes+1))
	if readErr != nil {
		return wrapAgentRequestAttemptError(readErr, auth, authResult, false)
	}
	if len(resBody) > maxPanelResponseBytes {
		return wrapAgentRequestAttemptError(fmt.Errorf("panel response exceeds %d bytes", maxPanelResponseBytes), auth, authResult, false)
	}
	decodedBody := resBody
	var respEnv envelope
	var decryptErr error
	decryptedResponse := false
	responseAuthenticated := strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultAccepted)
	if err := json.Unmarshal(resBody, &respEnv); err == nil && respEnv.V == 1 {
		if plain, err := decryptForPanel(respEnv, cfg.Token, panelURL, res.Header.Get(encryptedResponseClockHeader)); err == nil {
			decodedBody = plain
			decryptedResponse = true
			responseAuthenticated = true
		} else {
			decryptErr = err
		}
	}
	if auth.version == "v2" && !responseAuthenticated && strings.EqualFold(strings.TrimSpace(authResult), agentAuthResultRejected) {
		invalidateAgentAuthChallenges(panelURL, auth.challengeGeneration)
	}
	if res.StatusCode >= 300 {
		var migrated struct {
			PanelURL     string        `json:"panelUrl"`
			AgentUpgrade *agentUpgrade `json:"agentUpgrade"`
		}
		if decryptedResponse && json.Unmarshal(decodedBody, &migrated) == nil {
			panelURL := strings.TrimSpace(migrated.PanelURL)
			if panelURL == "" && migrated.AgentUpgrade != nil {
				panelURL = strings.TrimSpace(migrated.AgentUpgrade.PanelURL)
			}
			if panelURL != "" {
				return wrapAgentRequestAttemptError(migratedPanelError{PanelURL: panelURL}, auth, authResult, responseAuthenticated)
			}
		}
		if decryptErr != nil {
			return wrapAgentRequestAttemptError(
				agentHTTPStatusError{StatusCode: res.StatusCode, Status: res.Status, Detail: decryptErr.Error()},
				auth, authResult, responseAuthenticated,
			)
		}
		return wrapAgentRequestAttemptError(
			agentHTTPStatusError{StatusCode: res.StatusCode, Status: res.Status, Detail: formatPanelErrorBody(decodedBody)},
			auth, authResult, responseAuthenticated,
		)
	}
	if decryptErr != nil {
		return wrapAgentRequestAttemptError(decryptErr, auth, authResult, responseAuthenticated)
	}
	if !decryptedResponse {
		return wrapAgentRequestAttemptError(fmt.Errorf("panel sync success response is not encrypted"), auth, authResult, false)
	}
	if err := json.Unmarshal(decodedBody, out); err != nil {
		return wrapAgentRequestAttemptError(err, auth, authResult, responseAuthenticated)
	}
	observeAgentOwnershipResponse(decodedBody, decryptedResponse)
	if elapsed := time.Since(startedAt); elapsed >= agentSlowRequestThreshold && shouldLogAgentReport("post-slow:"+path, agentReportLogInterval) {
		logf("agent request slow path=%s duration=%s status=%d", path, elapsed.Round(time.Millisecond), res.StatusCode)
	}
	return nil
}

func formatPanelErrorBody(body []byte) (detail string) {
	defer func() {
		const maxErrorBytes = 2048
		if len(detail) > maxErrorBytes {
			for offset := range detail {
				if offset >= maxErrorBytes {
					detail = detail[:offset] + "…"
					break
				}
			}
		}
	}()
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return ""
	}
	var panelErr panelErrorResp
	if err := json.Unmarshal(body, &panelErr); err != nil {
		return trimmed
	}
	parts := make([]string, 0, 3)
	if panelErr.Error != "" {
		parts = append(parts, panelErr.Error)
	}
	if panelErr.Message != "" && panelErr.Message != panelErr.Error {
		parts = append(parts, panelErr.Message)
	}
	if panelErr.Hint != "" {
		parts = append(parts, "提示: "+panelErr.Hint)
	}
	if len(parts) == 0 {
		return trimmed
	}
	return strings.Join(parts, "；")
}

func logAgentCommError(scope string, err error) {
	if err == nil || agentSuperseded.Load() {
		return
	}
	scope = strings.TrimSpace(scope)
	if scope == "" {
		scope = "unknown"
	}
	if isTransientAgentCommError(err) {
		if shouldLogAgentReport("agent-comm-transient:"+scope, transientAgentCommLogInterval) {
			logf("agent communication temporary issue scope=%s; will retry: %v", scope, err)
		}
		return
	}
	if shouldLogAgentReport("agent-comm-error:"+scope, agentReportLogInterval) {
		logf("agent communication error scope=%s: %v", scope, err)
	}
}

func isTransientAgentCommError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(strings.TrimSpace(err.Error()))
	if msg == "" {
		return false
	}
	permanentMarkers := []string{
		"400 bad request",
		"401 unauthorized",
		"403 forbidden",
		"mac verification failed",
		"invalid encrypted request",
		"decryption failed",
	}
	for _, marker := range permanentMarkers {
		if strings.Contains(msg, marker) {
			return false
		}
	}
	transientMarkers := []string{
		"520",
		"502 bad gateway",
		"503 service unavailable",
		"504 gateway timeout",
		"internal_error",
		"stream error",
		"connection reset",
		"connection refused",
		"connection aborted",
		"unexpected eof",
		"eof",
		"timeout",
		"temporarily unavailable",
		"tls handshake timeout",
		"no such host",
	}
	for _, marker := range transientMarkers {
		if strings.Contains(msg, marker) {
			return true
		}
	}
	return false
}

func isRetryableHeartbeatError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var networkErr net.Error
	if errors.As(err, &networkErr) && (networkErr.Timeout() || networkErr.Temporary()) {
		return true
	}
	var statusErr agentHTTPStatusError
	if errors.As(err, &statusErr) {
		return statusErr.StatusCode == http.StatusRequestTimeout ||
			statusErr.StatusCode == http.StatusTooEarly ||
			statusErr.StatusCode == http.StatusTooManyRequests ||
			statusErr.StatusCode >= http.StatusInternalServerError
	}
	return isTransientAgentCommError(err)
}

func isClockSyncCandidateError(err error) bool {
	if err == nil {
		return false
	}
	if agentRequestResponseAuthenticated(err) {
		return false
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "mac verification failed") {
		return false
	}
	if strings.Contains(msg, "timestamp") || strings.Contains(msg, "replay protection") {
		return true
	}
	if strings.Contains(msg, "400 bad request") || strings.Contains(msg, "401 unauthorized") {
		return true
	}
	if strings.Contains(msg, "event stream status: 400") || strings.Contains(msg, "event stream status: 401") {
		return true
	}
	if strings.Contains(msg, "invalid encrypted request") || strings.Contains(msg, "decryption failed") {
		return true
	}
	return false
}

func encrypt(payload any, token string) (envelope, error) {
	return encryptAt(payload, token, time.Now().UnixMilli())
}

func encryptAt(payload any, token string, ts int64) (envelope, error) {
	plain, _ := json.Marshal(payload)
	keyEnc := sha256.Sum256([]byte(token + "|forwardx-agent-v1"))
	keyMac := sha256.Sum256([]byte(token + "|forwardx-agent-mac"))
	iv := make([]byte, aes.BlockSize)
	if _, err := rand.Read(iv); err != nil {
		return envelope{}, err
	}
	block, err := aes.NewCipher(keyEnc[:])
	if err != nil {
		return envelope{}, err
	}
	ct := make([]byte, len(plain))
	cipher.NewCTR(block, iv).XORKeyStream(ct, plain)
	mac := calcMAC(keyMac[:], iv, ct, ts)
	return envelope{V: 1, IV: hex.EncodeToString(iv), CT: hex.EncodeToString(ct), MAC: hex.EncodeToString(mac), TS: ts}, nil
}

func decrypt(env envelope, token string) ([]byte, error) {
	return decryptForPanel(env, token, "", "")
}

// decryptForPanel authenticates the envelope before using the optional panel
// time header. This lets an Agent tolerate a bounded clock skew without
// allowing an unauthenticated response header to bypass the MAC check.
func decryptForPanel(env envelope, token, panelURL, serverTimeHeader string) ([]byte, error) {
	keyEnc := sha256.Sum256([]byte(token + "|forwardx-agent-v1"))
	keyMac := sha256.Sum256([]byte(token + "|forwardx-agent-mac"))
	iv, err := hex.DecodeString(env.IV)
	if err != nil {
		return nil, err
	}
	ct, err := hex.DecodeString(env.CT)
	if err != nil {
		return nil, err
	}
	got, _ := hex.DecodeString(env.MAC)
	want := calcMAC(keyMac[:], iv, ct, env.TS)
	if !hmac.Equal(got, want) {
		return nil, fmt.Errorf("mac verification failed")
	}
	if serverTime, ok := parseEncryptedResponseTime(serverTimeHeader); ok {
		observeEncryptedResponseClock(panelURL, serverTime)
	}
	now := encryptedResponseNow(panelURL)
	responseAge := now.Sub(time.UnixMilli(env.TS))
	if env.TS <= 0 || responseAge > encryptedResponseReplayWindow || responseAge < -encryptedResponseReplayWindow {
		return nil, fmt.Errorf("encrypted response timestamp out of window")
	}
	encryptedResponseReplayMu.Lock()
	for key, expiresAt := range encryptedResponseReplay {
		if expiresAt.Before(now) {
			delete(encryptedResponseReplay, key)
		}
	}
	if _, exists := encryptedResponseReplay[env.MAC]; exists {
		encryptedResponseReplayMu.Unlock()
		return nil, fmt.Errorf("encrypted response replay detected")
	}
	if len(encryptedResponseReplay) >= encryptedResponseReplayCacheLimit {
		var oldestKey string
		var oldestExpiry time.Time
		for key, expiresAt := range encryptedResponseReplay {
			if oldestKey == "" || expiresAt.Before(oldestExpiry) {
				oldestKey, oldestExpiry = key, expiresAt
			}
		}
		if oldestKey != "" {
			delete(encryptedResponseReplay, oldestKey)
		}
	}
	encryptedResponseReplay[env.MAC] = now.Add(encryptedResponseReplayWindow)
	encryptedResponseReplayMu.Unlock()
	block, err := aes.NewCipher(keyEnc[:])
	if err != nil {
		return nil, err
	}
	plain := make([]byte, len(ct))
	cipher.NewCTR(block, iv).XORKeyStream(plain, ct)
	return plain, nil
}

func parseEncryptedResponseTime(raw string) (time.Time, bool) {
	now := time.Now()
	offset, ok := parseEncryptedResponseClockOffsetAt(raw, now)
	if !ok {
		return time.Time{}, false
	}
	return now.Add(offset), true
}

func parseEncryptedResponseClockOffsetAt(raw string, now time.Time) (time.Duration, bool) {
	value, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || value <= 0 {
		return 0, false
	}
	offset := time.UnixMilli(value).Sub(now)
	if absDuration(offset) > encryptedResponseClockMaxOffset {
		return 0, false
	}
	return offset, true
}

func encryptedResponseClockHeaderAt(offset time.Duration, now time.Time) string {
	return strconv.FormatInt(now.Add(offset).UnixMilli(), 10)
}

func observeEncryptedResponseClock(panelURL string, serverTime time.Time) {
	panelURL = normalizePanelURL(panelURL)
	if panelURL == "" || serverTime.IsZero() {
		return
	}
	offset := serverTime.Sub(time.Now())
	if absDuration(offset) > encryptedResponseClockMaxOffset {
		return
	}
	encryptedResponseClockMu.Lock()
	encryptedResponseClock[panelURL] = offset
	encryptedResponseClockMu.Unlock()
}

func encryptedResponseNow(panelURL string) time.Time {
	offset := time.Duration(0)
	if normalized := normalizePanelURL(panelURL); normalized != "" {
		encryptedResponseClockMu.RLock()
		offset = encryptedResponseClock[normalized]
		encryptedResponseClockMu.RUnlock()
	}
	return time.Now().Add(offset)
}

func hasEncryptedResponseClock(panelURL string) bool {
	normalized := normalizePanelURL(panelURL)
	if normalized == "" {
		return false
	}
	encryptedResponseClockMu.RLock()
	_, ok := encryptedResponseClock[normalized]
	encryptedResponseClockMu.RUnlock()
	return ok
}

func absDuration(value time.Duration) time.Duration {
	if value < 0 {
		return -value
	}
	return value
}

func resetEncryptedResponseStateForTests() {
	encryptedResponseReplayMu.Lock()
	encryptedResponseReplay = make(map[string]time.Time)
	encryptedResponseReplayMu.Unlock()
	encryptedResponseClockMu.Lock()
	encryptedResponseClock = make(map[string]time.Duration)
	encryptedResponseClockMu.Unlock()
}

func calcMAC(key, iv, ct []byte, ts int64) []byte {
	buf := bytes.NewBufferString("v1")
	buf.Write(iv)
	buf.Write(ct)
	tsb := make([]byte, 8)
	binary.BigEndian.PutUint64(tsb, uint64(ts))
	buf.Write(tsb)
	m := hmac.New(sha256.New, key)
	m.Write(buf.Bytes())
	return m.Sum(nil)
}
