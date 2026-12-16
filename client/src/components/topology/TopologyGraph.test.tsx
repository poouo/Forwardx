import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { layoutTopologyGraph } from "@shared/topology";
import { TopologyGraph } from "./TopologyGraph";
import { LatencySparkline } from "./LatencySparkline";
import { RuleTopologyOverview, groupTopologyRules, zoomAt } from "./RuleTopologyOverview";

const graph = layoutTopologyGraph({
  nodes: [
    { id: "source", kind: "source", layer: 0, label: "来源", status: "unknown" },
    { id: "entry", kind: "host", layer: 1, label: "入口主机", status: "ok", latencyMs: 12 },
    { id: "backup", kind: "host", layer: 1, label: "备用主机", status: "ok", isBackup: true },
    { id: "exit", kind: "host", layer: 2, label: "出口主机", status: "error", latencyMs: 180 },
  ],
  edges: [
    { id: "e1", from: "source", to: "entry", status: "ok" },
    { id: "e2", from: "source", to: "backup", status: "ok", dashed: true },
    { id: "e3", from: "entry", to: "exit", status: "error", label: "1.2.3.4:80" },
  ],
});

test("TopologyGraph renders nodes, edges, backup dashed path and target label", () => {
  const html = renderToStaticMarkup(<TopologyGraph graph={graph} />);
  assert.match(html, /入口主机/);
  assert.match(html, /备用主机/);
  assert.match(html, /出口主机/);
  assert.match(html, /1\.2\.3\.4:80/);
  assert.match(html, /12 ms/);
  assert.match(html, /180 ms/);
  assert.match(html, /stroke-dasharray="6 4"/);
  assert.match(html, /备用/);
});

test("TopologyGraph marks the selected node", () => {
  const html = renderToStaticMarkup(<TopologyGraph graph={graph} selectedNodeId="entry" />);
  assert.match(html, /aria-pressed="true"/);
});

test("LatencySparkline renders a path when enough samples exist", () => {
  const html = renderToStaticMarkup(<LatencySparkline points={[
    { at: 1, ms: 10 }, { at: 2, ms: 20 }, { at: 3, ms: null }, { at: 4, ms: 15 },
  ]} />);
  assert.match(html, /<path d="M/);
  assert.match(html, /<line x1="240"/);
  assert.match(html, /<circle cx="360"/);
});

test("LatencySparkline falls back to a no-data message with too few samples", () => {
  const html = renderToStaticMarkup(<LatencySparkline points={[{ at: 1, ms: 10 }]} />);
  assert.match(html, /暂无延迟曲线数据/);
});

const resources = {
  hosts: new Map([[1, { name: "入口 A" }]]),
  tunnels: new Map([[1, { name: "隧道 A" }]]),
  groups: new Map([[1, { name: "链 A", groupMode: "chain" }]]),
};

test("Topology keeps shared entries distinct by type and hides inaccessible resources", () => {
  const base = { id: 1, hostId: 1, name: "测试规则", sourcePort: 80 };
  const groups = groupTopologyRules([
    base, base, { ...base, id: 2 }, { ...base, id: 3, tunnelId: 1 },
    { ...base, id: 4, forwardGroupId: 1 }, { ...base, id: 5, resourceAccessAllowed: false },
  ], resources);
  assert.deepEqual(groups.map(g => g.rows.map(r => r.id)), [[1, 2], [3], [4], [5]]);
  assert.deepEqual(groups.map(g => g.name), ["入口 A", "隧道 A", "链 A", "主机"]);
});

test("Topology overview highlights one IPv6 route without removing other pages", () => {
  const rules = Array.from({ length: 121 }, (_, i) => ({
    id: i + 1, name: "规则 " + i, sourcePort: 5000 + i, targetIp: "2001:db8::1", targetPort: 443, hostId: 1,
  }));
  const html = renderToStaticMarkup(<RuleTopologyOverview rules={rules} resources={resources} total={121}
    selectedId={121} motion={false} refreshing={false} onSelect={() => {}} onRefresh={() => {}} />);
  assert.equal(html.match(/class="topo-flow"/g)?.length, 121);
  assert.equal(html.match(/data-rule="\d+"/g)?.length, 8);
  assert.match(html, /\+113 条匹配/);
  assert.equal(html.match(/data-muted="true"/g)?.length, 120);
  assert.match(html, /data-rule-id="121"[^>]*data-active="true"/);
  assert.match(html, /class="topo-lane topo-lane-origin"/);
  assert.match(html, /class="topo-lane topo-lane-rule"/);
  assert.match(html, /class="topo-lane topo-lane-target"/);
  assert.match(html, /规则 120 · :5120 → \[2001:db8::1\]:443/);
});

test("Zoom keeps the graph point under the cursor fixed", () => {
  const view = { x: 80, y: -60, scale: 0.5 };
  const zoomed = zoomAt(view, 2, 320, 180);
  assert.deepEqual(zoomed, { x: -640, y: -780, scale: 2 });
  assert.deepEqual(zoomAt(zoomed, view.scale, 320, 180), view);
});
