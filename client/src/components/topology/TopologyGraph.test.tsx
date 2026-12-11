import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { layoutTopologyGraph } from "@shared/topology";
import { TopologyGraph } from "./TopologyGraph";
import { LatencySparkline } from "./LatencySparkline";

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
});

test("LatencySparkline falls back to a no-data message with too few samples", () => {
  const html = renderToStaticMarkup(<LatencySparkline points={[{ at: 1, ms: 10 }]} />);
  assert.match(html, /暂无延迟曲线数据/);
});
