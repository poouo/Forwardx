import { countryLabelPoints } from "../shared/countryLabelPoints";
import { normalizeHostCountryOverride } from "../shared/hostCountry";

const countryNames = new Intl.DisplayNames("en", { type: "region" });

export function countryCodeToEmoji(countryCode: string | null | undefined) {
  const code = String(countryCode || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return "";
  return Array.from(code, char => String.fromCodePoint(0x1f1e6 + char.charCodeAt(0) - 65)).join("");
}

type HostGeoFields = {
  geoCountryCodeOverride?: string | null;
  geoCountryCode?: string | null;
  geoLatitudeMicro?: number | null;
  geoLongitudeMicro?: number | null;
};

export function hostGeoForDisplay<T extends HostGeoFields>(host: T) {
  const code = normalizeHostCountryOverride(host.geoCountryCodeOverride);
  if (!code) return { ...host, geoLocationApproximate: false };

  const matchesAutomaticCountry = host.geoCountryCode?.trim().toUpperCase() === code;
  const useLabelPoint = !matchesAutomaticCountry || host.geoLatitudeMicro == null || host.geoLongitudeMicro == null;
  const [lat, lng] = countryLabelPoints[code];
  return {
    ...host,
    geoCountryCode: code,
    geoCountryName: countryNames.of(code) ?? code,
    geoEmoji: countryCodeToEmoji(code),
    ...(!matchesAutomaticCountry && { geoRegion: null }),
    ...(useLabelPoint && { geoLatitudeMicro: Math.round(lat * 1_000_000), geoLongitudeMicro: Math.round(lng * 1_000_000) }),
    geoLocationApproximate: useLabelPoint,
  };
}
