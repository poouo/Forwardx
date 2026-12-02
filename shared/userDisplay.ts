export function formatUserDisplayLabel(label: string, displayRemark?: string | null) {
  const remark = displayRemark?.trim();
  return label && remark ? `${label} (${remark})` : label;
}
