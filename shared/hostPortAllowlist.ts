export const HOST_PORT_ALLOWLIST_ERROR = "自定义端口支持 1-65535 内的单端口和区间，请使用英文逗号分隔";

export function parseHostPortAllowlist(value: string | null | undefined) {
  const text = value?.trim() ?? "";
  const intervals: Array<{ start: number; end: number }> = [];
  let invalid = false;

  for (const token of text ? text.split(",") : []) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(token.trim());
    const start = Number(match?.[1]);
    const end = Number(match?.[2] ?? match?.[1]);
    if (!match || start < 1 || end > 65535 || start > end) {
      invalid = true;
      continue;
    }
    intervals.push({ start, end });
  }

  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: typeof intervals = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      last.end = Math.max(last.end, interval.end);
    } else {
      merged.push(interval);
    }
  }

  return {
    intervals: merged,
    invalid,
    normalized: merged.map(({ start, end }) => start === end ? String(start) : `${start}-${end}`).join(","),
    portCount: merged.reduce((count, { start, end }) => count + end - start + 1, 0),
  };
}
