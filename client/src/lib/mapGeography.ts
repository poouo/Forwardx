type MapCoordinate = [longitude: number, latitude: number];
type MapRing = MapCoordinate[];

export type GlobeCountry = { properties?: Record<string, unknown> | null; geometry: { type: string; coordinates: unknown } };

export function countryPolygons(country: GlobeCountry): MapRing[][] {
  const { type, coordinates } = country.geometry || {};
  if (type === "Polygon" && Array.isArray(coordinates)) return [coordinates as MapRing[]];
  return type === "MultiPolygon" && Array.isArray(coordinates) ? coordinates as MapRing[][] : [];
}

/** Natural Earth I projection, with north-positive coordinates scaled to degrees. */
export function projectFlatMap(longitude: number, latitude: number): [x: number, y: number] {
  // https://github.com/d3/d3-geo/blob/main/src/projection/naturalEarth1.js
  const radians = latitude * Math.PI / 180;
  const latitude2 = radians ** 2;
  const latitude4 = latitude2 ** 2;
  const width = 0.8707 - 0.131979 * latitude2 - 0.013791 * latitude4 + 0.003971 * latitude2 ** 5 - 0.001529 * latitude2 ** 6;
  const height = 1.007226 + 0.015085 * latitude2 - 0.044475 * latitude2 ** 3 + 0.028874 * latitude4 ** 2 - 0.005916 * latitude2 ** 5;
  return [longitude * width, latitude * height];
}

function flatMapSvgPoint(longitude: number, latitude: number) {
  const [x, y] = projectFlatMap(longitude, latitude);
  return `${x.toFixed(4)},${(-y).toFixed(4)}`;
}

export function flatMapLinePath(points: readonly MapCoordinate[]) {
  if (!points.length) return "";
  let path = `M${flatMapSvgPoint(...points[0])}`;
  for (let index = 1; index < points.length; index++) {
    const [longitude, latitude] = points[index - 1];
    const [endLongitude, endLatitude] = points[index];
    const dx = endLongitude - longitude;
    const dy = endLatitude - latitude;
    // Meridians and long geographic edges curve after projection.
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / 3));
    for (let step = 1; step < steps; step++) {
      path += `L${flatMapSvgPoint(longitude + dx * step / steps, latitude + dy * step / steps)}`;
    }
    path += `L${flatMapSvgPoint(endLongitude, endLatitude)}`;
  }
  return path;
}

export function countrySvgPath(country: GlobeCountry) {
  return countryPolygons(country).flatMap(polygon => polygon.filter(ring => ring.length).map(ring => `${flatMapLinePath(ring)}Z`)).join("");
}

const chineseNamesWithoutRegionCode: Record<string, string> = {
  CYN: "北塞浦路斯",
  NOR: "挪威",
  SOL: "索马里兰",
};

export function countryDisplayName(country: GlobeCountry, locale: string) {
  const properties = country.properties ?? {};
  if (properties.ISO_A2 === "TW" || properties.ADM0_A3 === "TWN") {
    return locale.startsWith("zh") ? "中国台湾" : "Taiwan, China";
  }
  const region = [properties.ISO_A2, properties.WB_A2, properties.ISO_N3].find(
    (value): value is string => typeof value === "string" && /^([A-Z]{2}|\d{3})$/.test(value),
  );
  if (region && typeof Intl.DisplayNames === "function") {
    const name = new Intl.DisplayNames(locale, { type: "region", fallback: "none" }).of(region);
    if (name) return name;
  }
  if (locale.startsWith("zh") && typeof properties.ADM0_A3 === "string") {
    const name = chineseNamesWithoutRegionCode[properties.ADM0_A3];
    if (name) return name;
  }
  return typeof properties.ADMIN === "string" ? properties.ADMIN : typeof properties.NAME === "string" ? properties.NAME : "";
}

function ringContains(ring: MapRing, lng: number, lat: number) {
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index++) {
    const [x, y] = ring[index];
    const [prevX, prevY] = ring[previous];
    if ((y > lat) !== (prevY > lat) && lng < (prevX - x) * (lat - y) / (prevY - y) + x) inside = !inside;
  }
  return inside;
}

/** The map dataset splits polygons at the antimeridian. Test each outer ring in its own bounds. */
export function createCountryPicker(countries: readonly GlobeCountry[]) {
  const polygons = countries.flatMap(country => countryPolygons(country).flatMap(([outer, ...holes]) => {
    if (!outer?.length) return [];
    let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity;
    for (const [lng, lat] of outer) {
      west = Math.min(west, lng);
      east = Math.max(east, lng);
      south = Math.min(south, lat);
      north = Math.max(north, lat);
    }
    return [{ country, outer, holes, west, east, south, north }];
  }));
  return (lng: number, lat: number) => polygons.find(({ outer, holes, west, east, south, north }) =>
    lng >= west && lng <= east && lat >= south && lat <= north && ringContains(outer, lng, lat) &&
    !holes.some(ring => ringContains(ring, lng, lat)),
  )?.country;
}

export type CountryEdge = { start: MapCoordinate; end: MapCoordinate; highlighted: boolean; countries: Set<GlobeCountry> };

export function countryEdgeIsVisible(edge: CountryEdge, lifted: { has(country: GlobeCountry): boolean }) {
  for (const country of edge.countries) if (lifted.has(country)) return false;
  return true;
}

export function countryBorderEdges(countries: readonly GlobeCountry[], highlighted: (country: GlobeCountry) => boolean) {
  const edges = new Map<string, CountryEdge>();
  for (const country of countries) {
    const active = highlighted(country);
    for (const polygon of countryPolygons(country)) {
      for (const ring of polygon) {
        for (let index = 1; index < ring.length; index++) {
          const start = ring[index - 1];
          const end = ring[index];
          if (Math.abs(start[0]) === 180 && Math.abs(end[0]) === 180) continue;
          const a = start.join(","), b = end.join(",");
          if (a === b) continue;
          const key = a < b ? `${a}|${b}` : `${b}|${a}`;
          const existing = edges.get(key);
          if (existing) {
            existing.highlighted ||= active;
            existing.countries.add(country);
          } else edges.set(key, { start, end, highlighted: active, countries: new Set([country]) });
        }
      }
    }
  }
  return edges.values();
}
