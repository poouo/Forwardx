import { t } from "@/i18n";

/** Minimal latency sparkline (no chart dependency, no animation). */
export function LatencySparkline({
  points,
  height = 64,
}: {
  points: Array<{ at: number; ms: number | null }>;
  height?: number;
}) {
  const samples = points.filter((point) => point.ms != null && Number.isFinite(point.ms as number));
  if (samples.length < 2) {
    return <p className="text-xs text-muted-foreground">{t("暂无延迟曲线数据")}</p>;
  }
  const width = 360;
  const max = Math.max(...samples.map((point) => point.ms as number), 1);
  const min = Math.min(...samples.map((point) => point.ms as number), 0);
  const span = Math.max(max - min, 1);
  const step = width / Math.max(samples.length - 1, 1);
  const path = samples
    .map((point, index) => {
      const x = index * step;
      const y = height - 6 - ((point.ms as number) - min) / span * (height - 12);
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={t("延迟曲线")}>
      <path d={path} fill="none" stroke="#16a34a" strokeWidth={2} />
    </svg>
  );
}
