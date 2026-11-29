import { countryLabelPoints } from "./countryLabelPoints";

export function normalizeHostCountryOverride(value: string | null | undefined): string | null {
  const raw = value?.trim() ?? "";
  if (!/^[A-Za-z]{2}$/.test(raw)) return null;
  const code = raw.toUpperCase();
  return Object.hasOwn(countryLabelPoints, code) ? code : null;
}
