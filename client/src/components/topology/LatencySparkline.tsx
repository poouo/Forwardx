import { useId } from "react";
import { t } from "@/i18n";

/** Minimal latency sparkline (no chart dependency, no animation). */
export function LatencySparkline({
  points,
  height = 64,
}: {
  points: Array<{ at: number; ms: number | null }>;
  height?: number;
}) {
  const gradient = useId();
  const timeline = points.filter(p => Number.isFinite(p.at)).sort((a, b) => a.at - b.at);
  const samples = timeline.filter((point) => point.ms != null && Number.isFinite(point.ms));
  if (samples.length < 2) {
    return <p className="text-xs text-muted-foreground">{t("暂无延迟曲线数据")}</p>;
  }
  const width = 360;
  const max = Math.max(...samples.map((point) => point.ms as number), 1);
  const min = Math.min(...samples.map((point) => point.ms as number), 0);
  const span = Math.max(max - min, 1);
  const start = timeline[0].at;
  const duration = Math.max(1, timeline[timeline.length - 1].at - start);
  const lines: Array<Array<[number, number]>> = [];
  const gaps: number[] = [];
  let segment: Array<[number, number]> = [];
  for (const point of timeline) {
    const x = width * (point.at - start) / duration;
    if (point.ms == null || !Number.isFinite(point.ms)) {
      gaps.push(x);
      segment = [];
      continue;
    }
    if (!segment.length) lines.push(segment);
    segment.push([x, height - 6 - (point.ms - min) / span * (height - 12)]);
  }
  return (
    <svg data-latency-series="" width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label={t("延迟曲线")}>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#35e9c2" stopOpacity=".32" />
          <stop offset="1" stopColor="#35e9c2" stopOpacity="0" />
        </linearGradient>
      </defs>
      {lines.map((line, index) => {
        const path = line.map(([x, y], i) => (i ? "L" : "M") + x.toFixed(2) + "," + y.toFixed(2)).join(" ");
        if (line.length === 1) return <circle key={index} cx={line[0][0]} cy={line[0][1]} r="1.3" fill="#6af8df" />;
        return <g key={index}>
          <path d={path + " V" + height + " H" + line[0][0] + " Z"} fill={`url(#${gradient})`} />
          <path d={path} fill="none" stroke="#52f4d4" strokeWidth={1.8} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </g>;
      })}
      {gaps.map((x, i) => <line key={i} x1={x} x2={x} y1={height - 9} y2={height} stroke="#ff789b" strokeWidth={2} vectorEffect="non-scaling-stroke" />)}
    </svg>
  );
}
