import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type RefObject } from "react";
import { getFormatLocale, t } from "@/i18n";
import { countryFeatureHasCode } from "@/lib/countryFeatures";
import { countryBorderEdges, countryDisplayName, countryEdgeIsVisible, countrySvgPath, flatMapLinePath, projectFlatMap, type GlobeCountry } from "@/lib/mapGeography";
import type { ThreeGlobeView } from "./ThreeGlobe";

type MapView = [x: number, y: number, zoom: number];
type FlatMapMarker = {
  id: number; lat: number; lng: number; name: string; color: string;
  tooltip: () => string; onClick: () => void;
};

const OVERVIEW: MapView = [0, 0, 1];
const [WORLD_EAST] = projectFlatMap(180, 0);
const [, WORLD_NORTH] = projectFlatMap(0, 90);
const OVERVIEW_MARGIN = 8;
const COUNTRY_LIFT_MS = 180;
const GRID = [
  ...Array.from({ length: 11 }, (_, index) => {
    const longitude = -150 + 30 * index;
    return flatMapLinePath([[longitude, -85], [longitude, 85]]);
  }),
  ...Array.from({ length: 5 }, (_, index) => {
    const latitude = -60 + 30 * index;
    return flatMapLinePath([[-180, latitude], [180, latitude]]);
  }),
].join("");

const MapSurface = memo(function MapSurface({ countries, countryCodes, lifted }: { countries: readonly GlobeCountry[]; countryCodes: string; lifted: ReadonlySet<GlobeCountry> }) {
  const { areas, edges } = useMemo(() => {
    const codes = new Set(countryCodes.split(","));
    const highlighted = (country: GlobeCountry) => countryFeatureHasCode(country, codes);
    const areas = countries.map((country, index) => ({
      index, country, path: countrySvgPath(country), highlighted: highlighted(country),
    }));
    const edges = Array.from(countryBorderEdges(countries, highlighted), edge => ({ edge, path: flatMapLinePath([edge.start, edge.end]) }));
    return { areas, edges };
  }, [countries, countryCodes]);
  const { boundaries, highlightedBoundaries } = useMemo(() => {
    const normal: string[] = [];
    const active: string[] = [];
    for (const { edge, path } of edges) {
      if (countryEdgeIsVisible(edge, lifted)) (edge.highlighted ? active : normal).push(path);
    }
    return { boundaries: normal.join(""), highlightedBoundaries: active.join("") };
  }, [edges, lifted]);

  return <>
    {areas.map(area => <path key={area.index} d={area.path} data-country-index={area.index} data-highlighted={area.highlighted}
      data-lifted={lifted.has(area.country) || undefined} className="flat-map-land" fillRule="evenodd" />)}
    <path className="flat-map-grid" d={GRID} vectorEffect="non-scaling-stroke" />
    <path className="flat-map-boundary" d={boundaries} vectorEffect="non-scaling-stroke" />
    <path className="flat-map-boundary flat-map-boundary-highlighted" d={highlightedBoundaries} vectorEffect="non-scaling-stroke" />
  </>;
});

function FlatCountryLift({ country, active, animated, scale, onLand }: {
  country: GlobeCountry; active: boolean; animated: boolean; scale: number; onLand: (country: GlobeCountry) => void;
}) {
  const [raised, setRaised] = useState(false);
  const shape = useMemo(() => ({
    fill: countrySvgPath(country),
    boundary: Array.from(countryBorderEdges([country], () => false), edge => flatMapLinePath([edge.start, edge.end])).join(""),
  }), [country]);
  useEffect(() => {
    if (!animated) {
      if (!active) onLand(country);
      return;
    }
    if (active) {
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setRaised(true));
      });
      return () => cancelAnimationFrame(frame);
    }
    setRaised(false);
    const timer = window.setTimeout(() => onLand(country), COUNTRY_LIFT_MS + 30);
    return () => window.clearTimeout(timer);
  }, [active, animated, country, onLand]);

  return <g className="flat-map-country-hover" data-raised={animated ? raised : active}
    style={{ "--flat-map-lift": `${-6 / scale}px`, "--flat-map-lift-duration": `${COUNTRY_LIFT_MS}ms` } as CSSProperties}>
    <path className="flat-map-country-hover-fill" d={shape.fill} fillRule="evenodd" />
    <path className="flat-map-country-hover-boundary" d={shape.boundary} vectorEffect="non-scaling-stroke" />
  </g>;
}

function updateMapZoom(view: MapView, nextZoom: number, x = 0, y = 0, fit = 1): MapView {
  const zoom = Math.max(1, Math.min(8, nextZoom));
  const offset = (1 / view[2] - 1 / zoom) / fit;
  return constrainMapView([view[0] + x * offset, view[1] - y * offset, zoom]);
}

function constrainMapView([x, y, zoom]: MapView): MapView {
  return [Math.max(-WORLD_EAST, Math.min(WORLD_EAST, x)), Math.max(-WORLD_NORTH, Math.min(WORLD_NORTH, y)), zoom];
}

export default function HostFlatMap({ size, viewRef, countries, countryCodes, markers, selectedId, animated, onReady }: {
  size: { width: number; height: number };
  viewRef: RefObject<ThreeGlobeView | undefined>;
  countries: readonly GlobeCountry[];
  countryCodes: string;
  markers: FlatMapMarker[];
  selectedId?: number;
  animated: boolean;
  onReady: (ready: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const [view, setView] = useState<MapView>(OVERVIEW);
  const currentView = useRef(view);
  const targetView = useRef<MapView>(view);
  const viewFrame = useRef(0);
  const [hoveredId, setHoveredId] = useState<number>();
  const [hoveredCountry, setHoveredCountry] = useState<GlobeCountry>();
  const hoveredCountryRef = useRef<GlobeCountry>(undefined);
  const [liftedCountries, setLiftedCountries] = useState<GlobeCountry[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const fit = Math.min(size.width / (2 * (WORLD_EAST + OVERVIEW_MARGIN)), size.height / (2 * (WORLD_NORTH + OVERVIEW_MARGIN)));
  const scale = fit * view[2];
  const { width, height } = size;
  const lifted = useMemo(() => new Set(liftedCountries), [liftedCountries]);
  const countryName = hoveredCountry ? countryDisplayName(hoveredCountry, getFormatLocale()) : "";

  const showCountry = (country?: GlobeCountry) => {
    if (hoveredCountryRef.current === country) return;
    hoveredCountryRef.current = country;
    setHoveredCountry(country);
    if (country) setLiftedCountries(previous => previous.includes(country) ? previous : [...previous, country]);
  };
  const landCountry = useCallback((country: GlobeCountry) => {
    if (hoveredCountryRef.current !== country) setLiftedCountries(previous => previous.filter(item => item !== country));
  }, []);

  const updateCountryHover = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || pointers.current.size) return;
    const index = (event.target as Element).getAttribute("data-country-index");
    showCountry(index === null ? undefined : countries[Number(index)]);
  };

  const stopViewMotion = useCallback(() => {
    cancelAnimationFrame(viewFrame.current);
    viewFrame.current = 0;
    targetView.current = currentView.current;
  }, []);
  const changeView = useCallback((next: MapView, duration = 210) => {
    stopViewMotion();
    const from = currentView.current;
    targetView.current = next;
    if (!animated || from.every((value, index) => value === next[index])) {
      currentView.current = next;
      setView(next);
      return;
    }
    const start = performance.now();
    const tick = (now: number) => {
      const progress = Math.max(0, Math.min(1, (now - start) / duration));
      const ease = 1 - (1 - progress) ** 3;
      const value: MapView = [
        from[0] + (next[0] - from[0]) * ease,
        from[1] + (next[1] - from[1]) * ease,
        1 / ((1 - ease) / from[2] + ease / next[2]),
      ];
      currentView.current = value;
      setView(value);
      viewFrame.current = progress < 1 ? requestAnimationFrame(tick) : 0;
    };
    viewFrame.current = requestAnimationFrame(tick);
  }, [animated, stopViewMotion]);
  useEffect(() => {
    if (!viewFrame.current) targetView.current = currentView.current = view;
  }, [view]);
  useEffect(() => stopViewMotion, [animated, stopViewMotion]);
  const latestChangeView = useRef(changeView);
  useEffect(() => { latestChangeView.current = changeView; }, [changeView]);
  useEffect(() => {
    viewRef.current = {
      focus: ({ lat, lng }) => latestChangeView.current(constrainMapView([...projectFlatMap(lng, lat), 2.4]), 360),
      reset: () => latestChangeView.current(OVERVIEW, 320),
      zoom: direction => latestChangeView.current(updateMapZoom(targetView.current, targetView.current[2] * (direction > 0 ? 1.25 : 0.8))),
      position: () => [...currentView.current],
      restore: position => latestChangeView.current(position, 360),
    };
    onReady(true);
    return () => {
      viewRef.current = undefined;
      onReady(false);
    };
  }, [onReady, viewRef]);

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const bounds = element.getBoundingClientRect();
      const x = event.clientX - bounds.left - bounds.width / 2;
      const y = event.clientY - bounds.top - bounds.height / 2;
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1);
      const factor = Math.exp(-Math.max(-200, Math.min(200, delta)) / 440);
      setHoveredId(undefined);
      const target = targetView.current;
      const next = updateMapZoom(target, target[2] * factor, x, y, fit);
      if (next[2] !== target[2]) changeView(next);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [changeView, fit]);

  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (pointers.current.delete(event.pointerId) && !pointers.current.size) setIsDragging(false);
  };
  const orderedMarkers = useMemo(() => {
    if (selectedId === undefined) return markers;
    const selected = markers.find(marker => marker.id === selectedId);
    return selected ? [selected, ...markers.filter(marker => marker.id !== selectedId)] : markers;
  }, [markers, selectedId]);
  const labelBounds: Array<{ x: number; y: number }> = [];
  const hovered = markers.find(marker => marker.id === hoveredId);

  return (
    <div ref={container} aria-label={t("平面主机地图")} tabIndex={0}
      className="flat-map-canvas absolute inset-0 select-none" data-dragging={isDragging}
      onPointerOver={updateCountryHover}
      onPointerLeave={() => showCountry()}
      onPointerDown={event => {
        if (event.button !== 0 || pointers.current.size >= 2 || (event.target as Element).closest("button")) return;
        stopViewMotion();
        event.currentTarget.setPointerCapture(event.pointerId);
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        setHoveredId(undefined);
        showCountry();
        setIsDragging(true);
      }}
      onPointerMove={event => {
        const pointer = pointers.current.get(event.pointerId);
        if (!pointer) {
          updateCountryHover(event);
          return;
        }
        const dx = event.clientX - pointer.x;
        const dy = event.clientY - pointer.y;
        const other = Array.from(pointers.current.values()).find(item => item !== pointer);
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (other) {
          const bounds = event.currentTarget.getBoundingClientRect();
          const x = (pointer.x + other.x) / 2 - bounds.left - bounds.width / 2;
          const y = (pointer.y + other.y) / 2 - bounds.top - bounds.height / 2;
          const factor = Math.max(1, Math.hypot(pointer.x + dx - other.x, pointer.y + dy - other.y)) /
            Math.max(1, Math.hypot(pointer.x - other.x, pointer.y - other.y));
          setView(previous => {
            const zoomed = updateMapZoom(previous, previous[2] * factor, x, y, fit);
            const nextScale = fit * zoomed[2];
            return constrainMapView([zoomed[0] - dx / (2 * nextScale), zoomed[1] + dy / (2 * nextScale), zoomed[2]]);
          });
        } else {
          setView(previous => constrainMapView([previous[0] - dx / scale, previous[1] + dy / scale, previous[2]]));
        }
      }}
      onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}
      onDoubleClick={event => {
        if ((event.target as Element).closest("button")) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        const x = event.clientX - bounds.left - bounds.width / 2;
        const y = event.clientY - bounds.top - bounds.height / 2;
        changeView(updateMapZoom(targetView.current, targetView.current[2] * 1.45, x, y, fit));
      }}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        const offsets: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
        const offset = offsets[event.key];
        if (!offset) return;
        event.preventDefault();
        stopViewMotion();
        setView(previous => constrainMapView([previous[0] + offset[0] * 40 / scale, previous[1] + offset[1] * 40 / scale, previous[2]]));
      }}>
      <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full"
        viewBox={`${view[0] - width / 2 / scale} ${-view[1] - height / 2 / scale} ${width / scale} ${height / scale}`}>
        <MapSurface countries={countries} countryCodes={countryCodes} lifted={lifted} />
        {liftedCountries.map(country => <FlatCountryLift key={countries.indexOf(country)} country={country}
          active={country === hoveredCountry} animated={animated} scale={scale} onLand={landCountry} />)}
      </svg>
      {orderedMarkers.map(marker => {
        const [markerX, markerY] = projectFlatMap(marker.lng, marker.lat);
        const x = width / 2 + (markerX - view[0]) * scale;
        const y = height / 2 - (markerY - view[1]) * scale;
        if (x < 8 || y < 8 || x > width - 8 || y > height - 8) return null;
        const active = marker.id === selectedId;
        const showName = active || (labelBounds.length < 24 && x > 70 && x < width - 70 && y < height - 55 &&
          labelBounds.every(label => Math.abs(x - label.x) > 120 || Math.abs(y - label.y) > 26));
        if (showName) labelBounds.push({ x, y });
        return <button key={marker.id} type="button" aria-label={marker.name} aria-pressed={active}
          className="flat-map-marker" data-active={active}
          style={{ left: x, top: y, color: marker.color }} onClick={marker.onClick}
          onPointerEnter={() => setHoveredId(marker.id)} onPointerLeave={() => setHoveredId(undefined)}>
          {showName && <span className="flat-map-marker-label">{marker.name}</span>}
        </button>;
      })}
      {hovered ? <div className="globe-tooltip-anchor absolute" dangerouslySetInnerHTML={{ __html: hovered.tooltip() }} />
        : countryName && <div key={countryName} className="globe-tooltip-anchor absolute"><span className="globe-country-name">{countryName}</span></div>}
    </div>
  );
}
