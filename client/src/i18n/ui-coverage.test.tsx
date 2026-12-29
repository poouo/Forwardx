import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { getLanguagePreference, initializeLanguage, setLanguagePreference, t } from "./index";
import { BUILTIN_WALLPAPERS, PERSONALIZATION_THEME_PRESETS } from "../../../shared/personalization";

const hasChinese = (value: string) => /\p{Script=Han}/u.test(value);

test("English network result states and built-in appearance options contain no Chinese", async () => {
  const previous = getLanguagePreference();
  try {
    setLanguagePreference("en");
    await initializeLanguage();
    const { ResultOutput, Iperf3Output, buildPendingOutput } = await import("../pages/LookingGlass");
    const { LatencyRating } = await import("../components/LatencyRating");
    const { LatencyStabilityStats } = await import("../components/LatencyStabilityStats");
    const { getLatencyStabilityStats } = await import("../lib/latencyChart");
    const output = renderToStaticMarkup(<>
      <ResultOutput result={null} liveOutput="" state="idle" />
      <Iperf3Output loading={false} onCopy={() => {}} />
      <LatencyRating isTimeout />
      <LatencyStabilityStats stats={getLatencyStabilityStats([])} />
    </>);
    assert.equal(hasChinese(output), false);
    assert.match(output, /Network Test Results/);
    assert.match(output, /Select a host, test type and target/);
    const completed = { taskId: "summary", target: "example.com", resolvedAddress: "192.0.2.1", resolvedAddresses: ["192.0.2.1"], exitCode: 0, timedOut: false, durationMs: 100, startedAt: "2026-10-19T00:00:00Z", finishedAt: "2026-10-19T00:00:01Z" };
    const ping = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "ping", output: "4 packets transmitted, 4 received, 0% packet loss\nrtt min/avg/max/mdev = 1.00/2.00/3.00/0.50 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(ping), false);
    assert.match(ping, /Latency standard deviation/);
    const route = renderToStaticMarkup(<ResultOutput result={{ ...completed, method: "traceroute", output: "1 * * *\n2 192.0.2.1 10.0 ms" }} liveOutput="" state="success" />);
    assert.equal(hasChinese(route), false);
    assert.match(route, /Silent or timed-out intermediate hops/);
    assert.equal(hasChinese(buildPendingOutput("tcp", "Test Host", "example.com", "443")), false);
    assert.match(buildPendingOutput("tcp", "Test Host", "example.com", "443"), /Target port: 443/);
    for (const item of PERSONALIZATION_THEME_PRESETS) {
      assert.equal(hasChinese(t(item.name)), false, item.name);
      assert.equal(hasChinese(t(item.description)), false, item.description);
    }
    for (const item of BUILTIN_WALLPAPERS) assert.equal(hasChinese(t(item.name)), false, item.name);
    // Substitutions and raw diagnostic text must not rewrite user-provided data.
    const raw = "用户自定义主机 <&> {1}";
    assert.equal(t("测试主机: {0}", [raw]), `Test host: ${raw}`);
    assert.match(renderToStaticMarkup(<ResultOutput result={null} liveOutput={raw} state="running" />), /用户自定义主机/);
    setLanguagePreference("zh-CN");
    await initializeLanguage();
    assert.match(renderToStaticMarkup(<ResultOutput result={null} liveOutput="" state="idle" />), /网络测试结果/);
    assert.match(buildPendingOutput("tcp", "测试机器", "example.com", "443"), /目标端口: 443/);
  } finally {
    setLanguagePreference(previous);
    await initializeLanguage();
  }
});

test("Appearance settings translate built-in names without rewriting uploaded filenames", () => {
  const source = readFileSync("client/src/components/themes/ThemeEditor.tsx", "utf8");
  const themes = readFileSync("client/src/components/ThemeManagementCard.tsx", "utf8");
  assert.match(themes, /theme\.builtin \? t\(theme\.name\) : theme\.name/);
  assert.match(themes, /theme\.builtin \? t\(theme\.description\) : theme\.description/);
  assert.match(source, /alt=\{translateText\(item\.name\)\}/);
  assert.match(source, /font-medium">\{translateText\(item\.name\)\}/);
  assert.match(source, /title=\{item\.name\}>\{item\.name\}/);
});

test("Theme navigation keeps the translated return action during loading and editing", () => {
  const editor = readFileSync("client/src/components/themes/ThemeEditor.tsx", "utf8");
  const manager = readFileSync("client/src/components/ThemeManagementCard.tsx", "utf8");
  assert.match(editor, /translateText\("返回主题管理"\)/);
  assert.match(editor, /<ThemeEditorHeader[^>]*onBack=\{handleBack\}/);
  assert.match(manager, /<ThemeEditorHeader[^>]*onBack=\{close\}/);
  assert.match(editor, /translateText\("放弃未保存的修改？"\)/);
});
