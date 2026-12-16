/** Handle the scalar boolean encodings returned by all three SQL drivers. */
export function dbBool(value: unknown, fallback = false) {
  if (value == null || value === "") return fallback;
  if (typeof value !== "string") return value === true || value === 1;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}
