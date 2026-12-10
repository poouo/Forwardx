import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getFormatLocale, t } from "@/i18n";
import { trpc } from "@/lib/trpc";
import HostCard from "./HostCard";
import { formatBytes, formatHostRenewalCost } from "./hostDisplay";

test("formatBytes clamps values at the largest supported unit", () => {
  assert.equal(formatBytes(1024 ** 5), "1 PB");
  assert.equal(formatBytes(1024 ** 6), "1024 PB");
});

test("formatBytes handles non-finite values", () => {
  assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
});

test("host renewal prices use short currency symbols and preserve a configured zero", () => {
  for (const currency of ["USD", "HKD", "CAD"] as const) {
    assert.equal(formatHostRenewalCost(1234, currency), "$12.34");
  }
  for (const [cents, currency] of [[550, "EUR"], [0, "JPY"]] as const) {
    assert.equal(formatHostRenewalCost(cents, currency),
      new Intl.NumberFormat(getFormatLocale(), { style: "currency", currency, currencyDisplay: "narrowSymbol", maximumFractionDigits: 2 }).format(cents / 100));
  }
  assert.equal(formatHostRenewalCost(null, null), null);
  assert.equal(formatHostRenewalCost(1234, "invalid"), null);
});

test("offline cards retain their metric layout with and without a last server sample", () => {
  const queryClient = new QueryClient();
  const client = trpc.createClient({ links: [] });
  const recordedAt = new Date("2026-11-22T12:00:00.000Z");
  const render = (compact: boolean, metrics: any[] | null) => renderToStaticMarkup(createElement(
    trpc.Provider, { client, queryClient, children: createElement(QueryClientProvider, {
      client: queryClient,
      children: createElement(HostCard, {
        host: { id: 1, name: "Offline host", ip: "192.0.2.1", isOnline: false },
        canUpgrade: false, refreshInterval: false, compact, metrics,
        onEdit() {}, onDelete() {}, onUpgrade() {},
      }),
    }) },
  ));
  try {
    for (const compact of [false, true]) {
      const empty = render(compact, null);
      const snapshot = render(compact, [{
        recordedAt, cpuUsage: 23, memoryUsage: 0, networkIn: 4096, networkSpeedIn: 1000, uptime: 86400,
      }]);
      assert.doesNotMatch(empty, /暂无监控数据|No monitoring data/);
      assert.match(empty, />--<\/span>/);
      assert.doesNotMatch(empty, />0%<\/span>/);
      assert.equal((empty.match(/role="progressbar"/g) || []).length, 4);
      assert.ok(!empty.includes(t("最后上报")));
      const titles = Array.from(snapshot.matchAll(/title="([^"]*)"/g), (match) => match[1]);
      assert.ok(titles.some((title) => title.includes(t("离线")) && title.includes(t("最后上报"))
        && title.includes(recordedAt.toLocaleString(getFormatLocale(), { hour12: false }))));
      assert.ok(!snapshot.replace(/title="[^"]*"/g, "").includes(t("最后上报")));
      assert.doesNotMatch(snapshot, /<time\b/);
      assert.match(snapshot, />23%<\/span>/);
      assert.match(snapshot, />0%<\/span>/);
      assert.match(snapshot, />4 KB<\/span>/);
      assert.match(snapshot, />--\/s<\/span>/);
    }
  } finally {
    queryClient.clear();
  }
});
