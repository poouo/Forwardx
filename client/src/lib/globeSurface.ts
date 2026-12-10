import { CanvasTexture, ShapeUtils, SRGBColorSpace, Vector2, Vector3 } from "three";
import { countryBorderEdges, countryPolygons, type CountryEdge, type GlobeCountry } from "./mapGeography";

export type GlobeCoordinate = { lat: number; lng: number; alt?: number };

export function globePosition({ lat, lng, alt = 0 }: GlobeCoordinate, radius = 1) {
  const latitude = lat * Math.PI / 180;
  const longitude = lng * Math.PI / 180;
  const distance = radius * (1 + alt);
  return new Vector3(
    distance * Math.cos(latitude) * Math.cos(longitude),
    distance * Math.sin(latitude),
    -distance * Math.cos(latitude) * Math.sin(longitude),
  );
}

export function globeCoordinates(position: Vector3): GlobeCoordinate {
  return { lng: Math.atan2(-position.z, position.x) * 180 / Math.PI, lat: Math.atan2(position.y, Math.hypot(position.x, position.z)) * 180 / Math.PI };
}

export const COUNTRY_SURFACE_RADIUS = 1.003;

/** Triangulate the geographic rings, then subdivide long chords before projecting onto the sphere. */
export function globeCountryFillPositions(country: GlobeCountry) {
  const positions: number[] = [];
  const maxEdgeSquared = 4 ** 2;
  const appendTriangle = (a: Vector2, b: Vector2, c: Vector2) => {
    const ab = a.distanceToSquared(b), bc = b.distanceToSquared(c), ca = c.distanceToSquared(a);
    if (Math.max(ab, bc, ca) <= maxEdgeSquared) {
      for (const { x: lng, y: lat } of [a, b, c]) {
        const point = globePosition({ lng, lat }, COUNTRY_SURFACE_RADIUS);
        positions.push(point.x, point.y, point.z);
      }
      return;
    }
    if (bc > ab && bc >= ca) [a, b, c] = [b, c, a];
    else if (ca > ab) [a, b, c] = [c, a, b];
    const midpoint = a.clone().lerp(b, 0.5);
    appendTriangle(a, midpoint, c);
    appendTriangle(midpoint, b, c);
  };
  for (const polygon of countryPolygons(country)) {
    const [outer, ...holes] = polygon.map(ring => ring.map(([lng, lat]) => new Vector2(lng, lat)));
    if (!outer?.length) continue;
    const faces = ShapeUtils.triangulateShape(outer, holes);
    const vertices = outer.concat(...holes);
    for (const [a, b, c] of faces) appendTriangle(vertices[a], vertices[b], vertices[c]);
  }
  return positions;
}

export function globeRenderPixelRatio(width: number, height: number, devicePixelRatio: number) {
  return Math.min(devicePixelRatio || 1, 3, Math.sqrt(5_000_000 / Math.max(1, width * height)));
}

export function globeBorderPositions(countries: readonly GlobeCountry[], highlighted: (country: GlobeCountry) => boolean, radius = 1.0007) {
  const normal: number[] = [];
  const active: number[] = [];
  for (const edge of countryBorderEdges(countries, highlighted)) {
    (edge.highlighted ? active : normal).push(...globeEdgePositions(edge, radius));
  }
  return { normal, active };
}

export function globeEdgePositions({ start, end }: CountryEdge, radius = 1.0007) {
  const positions: number[] = [];
  const dLat = end[1] - start[1];
  const dLng = ((end[0] - start[0] + 540) % 360) - 180;
  // Short chords stay on the visible side of the sphere's depth surface.
  const count = Math.ceil(Math.max(Math.abs(dLat), Math.abs(dLng), 1));
  const pointAt = (step: number) => globePosition({ lat: start[1] + dLat * step / count, lng: start[0] + dLng * step / count }, radius);
  let point = pointAt(0);
  for (let step = 1; step <= count; step++) {
    const next = pointAt(step);
    positions.push(point.x, point.y, point.z, next.x, next.y, next.z);
    point = next;
  }
  return positions;
}

export function drawGlobeSurface(countries: readonly GlobeCountry[], highlighted: (country: GlobeCountry) => boolean, primary: string, dark: boolean, maxTextureSize: number, waterOnly = false) {
  const canvas = document.createElement("canvas");
  const width = canvas.width = Math.min(countries.length ? 4096 : 256, maxTextureSize);
  const height = canvas.height = width / 2;
  const strokeScale = width / 2048;
  const context = canvas.getContext("2d");
  if (!context) return null;

  const water = context.createLinearGradient(0, 0, 0, height);
  water.addColorStop(0, dark ? "#153249" : "#dae8f5");
  water.addColorStop(0.53, dark ? "#12273d" : "#edf5fb");
  water.addColorStop(1, dark ? "#172b42" : "#d2e1ef");
  context.fillStyle = water;
  context.fillRect(0, 0, width, height);

  for (const country of waterOnly ? [] : countries) {
    const polygons = countryPolygons(country);
    const emphasis = highlighted(country);
    context.beginPath();
    for (const polygon of polygons) {
      for (const ring of polygon) {
        ring.forEach(([lng, lat], index) => {
          const x = (lng + 180) / 360 * width;
          const y = (90 - lat) / 180 * height;
          if (index === 0) context.moveTo(x, y);
          else context.lineTo(x, y);
        });
        context.closePath();
      }
    }
    context.fillStyle = dark ? "#294760" : "#bdcfdf";
    context.fill("evenodd");
    if (emphasis) {
      context.fillStyle = primary;
      context.globalAlpha = dark ? 0.5 : 0.32;
      context.fill("evenodd");
      context.globalAlpha = 1;
    }
  }

  context.beginPath();
  for (let lng = -150; lng < 180; lng += 30) {
    const x = (lng + 180) / 360 * width;
    context.moveTo(x, 0);
    context.lineTo(x, height);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    const y = (90 - lat) / 180 * height;
    context.moveTo(0, y);
    context.lineTo(width, y);
  }
  context.strokeStyle = dark ? "rgba(156,190,220,.13)" : "rgba(61,94,122,.12)";
  context.lineWidth = strokeScale;
  context.stroke();

  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}
