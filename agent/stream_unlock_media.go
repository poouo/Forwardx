package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
)

var streamUnlockNetflixTitle = regexp.MustCompile(`(?i)"metaData"\s*:\s*\{[^{}]{0,300}?"isAvailable"\s*:\s*(true|false)\b`)

func streamUnlockMediaPageState(id string, status int, body, effectiveURL string) (state, region, detail, evidence string) {
	state, detail, evidence = streamUnlockAvailabilityState(status, body, effectiveURL)
	region = streamUnlockProviderRegion(id, body)
	page, _ := url.Parse(effectiveURL)
	if id == "tiktok" && state != "error" && state != "blocked" && state != "challenge" {
		if strings.Contains(streamUnlockRestrictionText(body, effectiveURL), "discontinued operating tiktok in ") {
			if region == "" && page != nil && page.Hostname() == "www.tiktok.com" && strings.TrimRight(page.Path, "/") == "/hk/about" {
				region = "HK"
			}
			return "blocked", region, "TikTok 页面提示已停止在当地运营", "TikTok regional service notice"
		}
		if region == "HK" {
			return "blocked", region, "TikTok 将当前访客地区识别为香港，香港地区未开放", "TikTok visitor country HK"
		}
	}
	if id == "abema" && status == http.StatusForbidden && strings.Contains(streamUnlockRestrictionText(body, ""), "anonymous_ip") {
		return "blocked", region, "AbemaTV 拒绝匿名代理 IP", "Abema anonymous_ip"
	}
	if id == "netflix" && (status == http.StatusNotFound || status == http.StatusGone) && state == "unknown" {
		return "unknown", region, "测试片目不存在或当前不可访问，无法判断地区限制", "Netflix sample title not found"
	}
	if id == "youtube" && page != nil && strings.EqualFold(page.Hostname(), "www.google.cn") {
		return "blocked", "CN", "YouTube 入口跳转到 Google 中国", "YouTube redirect to google.cn"
	}
	if state != "available" {
		return
	}
	if status < 200 || status >= 300 || strings.TrimSpace(body) == "" {
		return "unknown", region, "平台未返回有效的检测页面", "no valid streaming response"
	}
	state, detail, evidence = "available", "公开页面可访问", "public page reachable"
	switch id {
	case "netflix":
		match := streamUnlockNetflixTitle.FindStringSubmatch(streamUnlockPageText(body))
		if len(match) > 1 && match[1] == "true" {
			return "available", region, "Netflix 确认测试片目在当前地区可用", "Netflix title metadata available"
		}
		if len(match) > 1 || strings.Contains(strings.ToLower(streamUnlockVisibleText(body)), "oh no!") {
			return "blocked", region, "Netflix 显示当前地区的测试片目不可用", "Netflix title unavailable"
		}
	case "youtube":
		// The purchase control is often rendered by ytInitialData rather than HTML.
		if page != nil && strings.EqualFold(page.Hostname(), "www.youtube.com") && strings.TrimRight(page.Path, "/") == "/premium" &&
			region != "" && strings.Contains(streamUnlockPageText(body), `"premiumPurchaseButtonRenderer"`) {
			return "available", region, "当前地区显示 YouTube Premium 订阅入口", "YouTube Premium purchase renderer"
		}
		visible := strings.ToLower(streamUnlockVisibleText(body))
		if strings.Contains(visible, "get youtube premium") || (strings.Contains(visible, "youtube premium") && strings.Contains(visible, "try it free")) {
			return "available", region, "当前地区显示 YouTube Premium 订阅入口", "YouTube Premium offer"
		}
	case "disney-plus":
		if page != nil && (page.Hostname() == "www.disneyplus.com" || page.Hostname() == "disneyplus.com") {
			for _, segment := range strings.Split(page.Path, "/") {
				if segment == "preview" {
					return "partial", region, "当前出口跳转到 Disney+ 预览站点", "Disney+ preview redirect"
				}
			}
		}
		for _, locale := range streamUnlockDisneyVisitor(body).AvailableLocales {
			if region != "" && strings.HasSuffix(strings.ToUpper(locale), "-"+region) {
				return "entry_reachable", region, "Disney+ 返回站点配置，尚未确认内容可播放", "Disney+ visitor storefront"
			}
		}
	case "tiktok":
		if page != nil && (page.Hostname() == "www.tiktok.com" || page.Hostname() == "tiktok.com") {
			switch strings.TrimRight(page.Path, "/") {
			case "", "/explore", "/foryou":
				switch streamUnlockTikTokFeedState(body) {
				case "blocked":
					return "blocked", region, "TikTok 视频列表提示当前国家或地区不可用", "TikTok video feed region restriction"
				case "available":
					return "available", region, "TikTok 返回公开视频列表", "TikTok public video feed"
				}
				if region != "" && (streamUnlockScript(body, "__UNIVERSAL_DATA_FOR_REHYDRATION__") != "" || streamUnlockScript(body, "SIGI_STATE") != "") {
					return "entry_reachable", region, "TikTok 入口可达，平台未返回可验证的视频列表", "TikTok visitor bootstrap without video feed"
				}
			}
		}
	case "bahamut":
		if page != nil && page.Hostname() == "ani.gamer.com.tw" {
			return "entry_reachable", region, "巴哈姆特页面可访问，尚未确认测试片目可播放", "Bahamut page reachable without playback proof"
		}
	case "spotify", "abema":
		if region != "" {
			return "entry_reachable", region, "平台入口返回地区信息，尚未确认内容可播放", "platform region only"
		}
	case "bilibili-tv":
		if page != nil && (page.Hostname() == "www.bilibili.tv" || page.Hostname() == "bilibili.tv") {
			return "entry_reachable", region, "平台公开页面可访问，尚未确认内容可播放", "public page reachable"
		}
	}
	return "unknown", region, "平台入口可访问，但缺少确认开放状态的字段", "no affirmative platform signal"
}

func streamUnlockTikTokFeedState(body string) string {
	type item struct {
		ID    string `json:"id"`
		Video struct {
			Duration int `json:"duration"`
		} `json:"video"`
	}
	var data struct {
		Scope map[string]json.RawMessage `json:"__DEFAULT_SCOPE__"`
	}
	script := streamUnlockScript(body, "__UNIVERSAL_DATA_FOR_REHYDRATION__")
	if json.Unmarshal([]byte(script), &data) != nil {
		return "unknown"
	}
	result := "unknown"
	for _, field := range []string{"webapp.foryou.video", "webapp.recommend-feed", "webapp.explore.categoryList"} {
		raw := data.Scope[field]
		if len(raw) == 0 {
			continue
		}
		if state, _, _ := streamUnlockAvailabilityState(http.StatusOK, string(raw), ""); state == "blocked" {
			return state
		}
		var feed struct {
			StatusCode int    `json:"statusCode"`
			ItemList   []item `json:"itemList"`
			Items      []item `json:"items"`
		}
		if json.Unmarshal(raw, &feed) != nil || feed.StatusCode != 0 {
			continue
		}
		for _, items := range [][]item{feed.ItemList, feed.Items} {
			for _, video := range items {
				if video.ID != "" && video.Video.Duration > 0 {
					result = "available"
				}
			}
		}
	}
	return result
}

func streamUnlockProbeTikTok(ctx context.Context, client *http.Client, provider streamUnlockProvider, family string, result streamUnlockProviderResult) streamUnlockProviderResult {
	if result.Status != "unknown" && result.Status != "entry_reachable" {
		return result
	}
	base := strings.TrimRight(provider.url, "/")
	for _, path := range []string{"/explore", "/foryou"} {
		provider.url = base + path
		fallback := streamUnlockProbePage(ctx, client, provider, family)
		if result.Region == "" {
			result.Region = fallback.Region
		}
		if fallback.Region == "" {
			fallback.Region = result.Region
		}
		switch fallback.Status {
		case "available", "blocked", "challenge":
			return fallback
		case "entry_reachable":
			result = fallback
		}
	}
	return result
}

func streamUnlockProbeBahamut(ctx context.Context, client *http.Client, provider streamUnlockProvider, family string) streamUnlockProviderResult {
	session := *client
	session.Jar, _ = cookiejar.New(nil)
	result := streamUnlockProbePage(ctx, &session, provider, family)
	if result.Status != "entry_reachable" {
		return result
	}
	get := func(path string) (string, bool) {
		status, body, finalURL, latency, challenged, err := streamUnlockHTTPGetPage(ctx, &session, "https://ani.gamer.com.tw"+path, true)
		if err != nil {
			return "", false
		}
		page, parseErr := url.Parse(finalURL)
		if parseErr != nil || page.Scheme != "https" || page.Hostname() != "ani.gamer.com.tw" {
			return "", false
		}
		state, detail, evidence := streamUnlockAvailabilityState(status, body, finalURL)
		if challenged || strings.Contains(streamUnlockRestrictionText(body, ""), "裝置驗證異常") {
			state, detail, evidence = streamUnlockChallengeState()
		}
		if state == "challenge" || state == "blocked" {
			result.Status, result.Detail, result.Evidence = state, detail, evidence
			result.HTTPStatus, result.LatencyMs = status, latency
		}
		return body, status == http.StatusOK && state == "available"
	}
	body, ok := get("/ajax/getdeviceid.php")
	var device struct {
		ID string `json:"deviceid"`
	}
	if !ok || json.Unmarshal([]byte(body), &device) != nil || strings.TrimSpace(device.ID) == "" {
		return result
	}
	// Request a sample episode's playback metadata, without fetching its media.
	query := url.Values{"sn": {"37783"}, "adID": {"89422"}, "device": {device.ID}}
	body, ok = get("/ajax/token.php?" + query.Encode())
	var playback struct {
		AnimeSN int    `json:"animeSn"`
		Source  string `json:"src"`
	}
	if ok && json.Unmarshal([]byte(body), &playback) == nil && playback.AnimeSN > 0 {
		if strings.TrimSpace(playback.Source) != "" {
			result.Status, result.Detail, result.Evidence = "available", "巴哈姆特为测试片目返回播放信息", "Bahamut sample playback metadata"
		} else {
			result.Detail, result.Evidence = "巴哈姆特返回测试片目信息，但未提供可验证的播放源", "Bahamut sample metadata without a playback source"
		}
	}
	return result
}

const streamUnlockNetflixLicensedTitle = "https://www.netflix.com/title/70143836"

func streamUnlockProbeNetflix(ctx context.Context, client *http.Client, provider streamUnlockProvider, family string) streamUnlockProviderResult {
	originalResult := make(chan streamUnlockProviderResult, 1)
	go func(original streamUnlockProvider) {
		originalResult <- streamUnlockProbePage(ctx, client, original, family)
	}(provider)
	provider.url = streamUnlockNetflixLicensedTitle
	licensed := streamUnlockProbePage(ctx, client, provider, family)
	original := <-originalResult
	return streamUnlockNetflixResult(original, licensed)
}

func streamUnlockNetflixResult(original, licensed streamUnlockProviderResult) streamUnlockProviderResult {
	licensedStatus := licensed.Status
	if licensed.Region == "" {
		licensed.Region = original.Region
		licensed.RegionSource = original.RegionSource
	}
	switch {
	case licensed.Status == "available" && original.Status == "available":
		licensed.Detail = "测试的 Netflix 自制与第三方片目均可用"
	case licensed.Status == "available" && original.Status == "blocked":
		licensed.Status = "partial"
		licensed.Detail = "测试的 Netflix 第三方片目可用，自制片不可用"
	case licensed.Status == "blocked" && original.Status == "available":
		licensed.Status = "partial"
		licensed.Detail = "测试的 Netflix 自制片可用，第三方片目不可用"
	case licensed.Status == "blocked" && original.Status == "blocked":
		licensed.Detail = "Netflix 自制与第三方测试片目均不可用"
	case licensed.Status == "error" && original.Status == "error":
	case licensed.Status == "challenge" || original.Status == "challenge":
		licensed.Status, licensed.Detail, _ = streamUnlockChallengeState()
	default:
		licensed.Status = "unknown"
		licensed.Detail = "Netflix 未返回足够的片目可用性证据"
	}
	licensed.Evidence = "Netflix original: " + original.Status + "; licensed: " + licensedStatus + " (" + licensed.Evidence + ")"
	return licensed
}
