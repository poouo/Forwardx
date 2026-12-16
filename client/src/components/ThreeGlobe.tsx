import { useEffect, useRef, useState, type RefObject } from "react";
import {
  AdditiveBlending, BackSide, BufferGeometry, CanvasTexture, Color, DirectionalLight, DoubleSide, DynamicDrawUsage, EqualStencilFunc, Float32BufferAttribute, Group, HemisphereLight,
  InstancedMesh, InterleavedBufferAttribute, Mesh, MeshBasicMaterial, MeshPhongMaterial, Object3D, PerspectiveCamera, Quaternion, ReplaceStencilOp,
  Ray, Raycaster, RingGeometry, Scene, ShaderMaterial, Sphere, SphereGeometry, Vector2, Vector3, WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { COUNTRY_SURFACE_RADIUS, drawGlobeSurface, globeBorderPositions, globeCoordinates, globeCountryFillPositions, globeEdgePositions, globePosition, globeRenderPixelRatio, type GlobeCoordinate } from "@/lib/globeSurface";
import { countryBorderEdges, countryDisplayName, countryEdgeIsVisible, createCountryPicker, type CountryEdge, type GlobeCountry } from "@/lib/mapGeography";
import { countryFeatureHasCode } from "@/lib/countryFeatures";
import { getFormatLocale } from "@/i18n";

export type ThreeGlobeView = {
  focus(point: GlobeCoordinate, altitude: number): void;
  reset(): void;
  zoom(direction: number): void;
  position(): [number, number, number];
  restore(position: [number, number, number]): void;
};
type GlobeHit = { key: string; tooltip?: () => string; onClick?: () => void };
export type GlobeMarker = GlobeCoordinate & GlobeHit & { color: string; size: number; pulse?: boolean };
export type GlobeLine = GlobeHit & { coords: GlobeCoordinate[]; color: string; width: number; opacity?: number; flowMs?: number; phase?: number };
export type GlobeLabel = GlobeCoordinate & { element: () => HTMLElement };

const HOME = { lat: 22, lng: 108 };
const HOME_ALTITUDE = 2;
const MIN_DISTANCE = 1.6;
const MAX_DISTANCE = 5;

function createCountryHighlight(country: GlobeCountry, maskMaterial: MeshBasicMaterial, baseLand: Color) {
  const group = new Group();
  const position = new Float32BufferAttribute(globeCountryFillPositions(country), 3);
  const geometry = new BufferGeometry().setAttribute("position", position).setAttribute("normal", position);
  const mask = new Mesh(geometry, maskMaterial);
  mask.renderOrder = 1;
  const fill = new Mesh(geometry, new MeshPhongMaterial({ side: DoubleSide, shininess: 12, specular: 0x152536 }));
  const edges = globeBorderPositions([country], () => false, COUNTRY_SURFACE_RADIUS + 0.0008).normal;
  const outline = new LineSegments2(new LineSegmentsGeometry().setPositions(edges),
    new LineMaterial({ linewidth: 1.9, transparent: true, depthWrite: false, alphaToCoverage: true }));
  fill.renderOrder = 3;
  outline.renderOrder = 2;
  group.add(fill, outline);

  return {
    group, mask,
    progress: 0,
    update(progress: number, color: Color, border: Color) {
      this.progress = progress;
      const ease = progress * progress * (3 - 2 * progress);
      group.scale.setScalar(1.0002 + ease * 0.021);
      fill.material.color.copy(baseLand).lerp(color, ease);
      outline.material.color.copy(border);
      outline.material.opacity = ease * 0.97;
    },
    dispose() {
      group.removeFromParent();
      mask.removeFromParent();
      geometry.dispose();
      fill.material.dispose();
      outline.geometry.dispose();
      outline.material.dispose();
    },
  };
}

function createGlobe(element: HTMLDivElement, labels: HTMLDivElement, tooltip: HTMLDivElement, onHover: (key: string | null) => void, onContextLost: () => void) {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true, stencil: true, powerPreference: "low-power" });
  const canvas = renderer.domElement;
  canvas.className = "globe-webgl-canvas";
  element.prepend(canvas);
  const scene = new Scene();
  const camera = new PerspectiveCamera(46, 1, 0.01, 16);
  camera.position.copy(globePosition(HOME, HOME_ALTITUDE + 1));
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.rotateSpeed = 0.6;
  controls.zoomSpeed = 0.8;
  controls.dampingFactor = 0.085;
  controls.minDistance = MIN_DISTANCE;
  controls.maxDistance = MAX_DISTANCE;
  controls.autoRotateSpeed = 0.28;
  controls.update();

  const geometry = new SphereGeometry(1, 128, 80);
  const surface = new MeshPhongMaterial({ color: 0xffffff, shininess: 12, specular: 0x152536 });
  // Repaint only the original footprint of each lifted country, using the same sphere and lighting as the base map.
  const countryMaskMaterial = new MeshBasicMaterial({ side: DoubleSide, colorWrite: false, depthWrite: false,
    stencilWrite: true, stencilRef: 1, stencilZPass: ReplaceStencilOp });
  const waterMaterial = surface.clone();
  waterMaterial.stencilWrite = true;
  waterMaterial.stencilRef = 1;
  waterMaterial.stencilFunc = EqualStencilFunc;
  const water = new Mesh(geometry, waterMaterial);
  water.renderOrder = 2;
  water.visible = false;
  const atmosphere = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    transparent: true,
    blending: AdditiveBlending,
    uniforms: { tint: { value: new Color("#236de9") }, opacity: { value: 0.35 } },
    vertexShader: `varying vec3 direction; varying vec3 normalView;
      void main() {
        vec4 positionView = modelViewMatrix * vec4(position, 1.0);
        normalView = normalize(normalMatrix * normal);
        direction = normalize(-positionView.xyz);
        gl_Position = projectionMatrix * positionView;
      }`,
    fragmentShader: `uniform vec3 tint; uniform float opacity;
      varying vec3 direction; varying vec3 normalView;
      void main() {
        float edge = abs(dot(normalize(normalView), normalize(direction)));
        float rim = pow(smoothstep(0.0, 0.345, edge), 2.0);
        gl_FragColor = vec4(tint, rim * opacity);
        #include <colorspace_fragment>
      }`,
  });
  const glow = new Mesh(geometry, atmosphere);
  glow.scale.setScalar(1.06);
  scene.add(new Mesh(geometry, surface), water, glow, new HemisphereLight(0xf1f8ff, 0xa8bed6, 1.35));
  const keyLight = new DirectionalLight(0xf1f8ff, 1.25);
  scene.add(keyLight, camera);
  camera.add(keyLight);
  keyLight.position.set(-3, 4, 7);

  const overlays = new Group();
  scene.add(overlays);
  const borders = new Group();
  scene.add(borders);
  const borderMaterials = [
    new LineMaterial({ linewidth: 1.1, transparent: true, opacity: 0.9, depthWrite: false, alphaToCoverage: true }),
    new LineMaterial({ linewidth: 1.5, transparent: true, opacity: 0.96, depthWrite: false, alphaToCoverage: true }),
  ];
  let borderEdges: Array<{ edge: CountryEdge; positions: number[] }> = [];
  let borderLines: LineSegments2[] = [];
  let refreshBorders = false;
  const clearBorders = () => {
    for (const mesh of borderLines) mesh.geometry.dispose();
    borders.clear();
  };
  function updateBorders() {
    const buffers = borderLines.map(mesh => (mesh.geometry.getAttribute("instanceStart") as InterleavedBufferAttribute).data);
    const lengths = [0, 0];
    for (const { edge, positions } of borderEdges) {
      if (!countryEdgeIsVisible(edge, countryHighlights)) continue;
      const index = Number(edge.highlighted);
      (buffers[index].array as Float32Array).set(positions, lengths[index]);
      lengths[index] += positions.length;
    }
    borderLines.forEach((mesh, index) => {
      mesh.geometry.instanceCount = lengths[index] / 6;
      buffers[index].needsUpdate = true;
    });
  }
  const glowGeometry = new LineGeometry();
  const glowMaterial = new LineMaterial({ transparent: true, opacity: 0.23, depthWrite: false });
  const pathGlow = new Line2(glowGeometry, glowMaterial);
  pathGlow.visible = false;
  overlays.add(pathGlow);
  const iconGeometry = new SphereGeometry(1, 12, 8);
  const iconMaterial = new MeshBasicMaterial({ color: 0xffffff });
  const ringGeometry = new RingGeometry(0.72, 1, 24);
  const ringMaterial = new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.48, depthWrite: false });
  let pins: InstancedMesh | undefined;
  let rings: InstancedMesh | undefined;
  let markers: GlobeMarker[] = [];
  let ringPositions: Vector3[] = [];
  let lines: Array<{ mesh: Line2; line: GlobeLine }> = [];
  let pickablePaths: Line2[] = [];
  let pathHits = new Map<Line2, GlobeLine>();
  let labelItems: Array<{ element: HTMLElement; position: Vector3 }> = [];
  let texture: CanvasTexture | null = null;
  let waterTexture: CanvasTexture | null = null;
  let waterTheme: { dark: boolean; hasCountries: boolean } | undefined;
  let hover: GlobeHit | null = null;
  let countryHover: GlobeCountry | undefined;
  let pickCountry = createCountryPicker([]);
  let countryData: readonly GlobeCountry[] | undefined;
  const countryHighlights = new Map<GlobeCountry, ReturnType<typeof createCountryHighlight>>();
  const countryFill = new Color();
  const countryBorder = new Color();
  const landColor = new Color();
  let activeKey: string | null = null;
  let animated = false;
  let autoRotate = false;
  let visible = false;
  let frame = 0;
  let width = 1;
  let height = 1;
  let lastFrame = 0;
  let down: Vector2 | null = null;
  let hoverPointer: { clientX: number; clientY: number } | null = null;
  let refreshHover = false;
  let cameraMove: { start: number; duration: number; from: Vector3; toDistance: number; rotation: Quaternion; zoom: boolean } | null = null;

  const scratch = new Object3D();
  const unitZ = new Vector3(0, 0, 1);
  const scratchRotation = new Quaternion();
  const projected = new Vector3();
  const projectedRay = new Ray();
  const globe = new Sphere(new Vector3(), 1);
  const hitPoint = new Vector3();
  const raycaster = new Raycaster();
  const pointer = new Vector2();
  raycaster.params.Line2 = { threshold: 5 };

  const requestRender = () => {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(draw);
  };

  function draw(now: number) {
    frame = 0;
    const delta = lastFrame ? Math.min(0.05, (now - lastFrame) / 1000) : 0;
    lastFrame = now;
    if (cameraMove) {
      const move = cameraMove;
      const t = Math.max(0, Math.min(1, (now - move.start) / move.duration));
      const easing = 1 - (1 - t) ** 3;
      camera.position.copy(move.from).normalize()
        .applyQuaternion(scratchRotation.identity().slerp(move.rotation, easing))
        .multiplyScalar(move.from.length() + (move.toDistance - move.from.length()) * easing);
      if (t === 1) cameraMove = null;
    }
    controls.autoRotate = autoRotate && !hoverPointer && !down;
    const cameraChanged = controls.update(delta);
    if (hoverPointer && (refreshHover || cameraChanged)) {
      refreshHover = false;
      camera.updateMatrixWorld();
      const hit = pick(hoverPointer);
      let country: GlobeCountry | undefined;
      if (!hit && raycaster.ray.intersectSphere(globe, hitPoint)) {
        const { lng, lat } = globeCoordinates(hitPoint);
        country = pickCountry(lng, lat);
      }
      setHover(hit, country);
    }
    let countryMoving = false;
    for (const [country, highlight] of countryHighlights) {
      const active = country === countryHover;
      const step = (delta || 1 / 60) / (active ? 0.24 : 0.17);
      const progress = animated ? Math.min(1, Math.max(0, highlight.progress + (active ? step : -step))) : Number(active);
      if (!active && progress === 0) {
        highlight.dispose();
        countryHighlights.delete(country);
        refreshBorders = true;
      } else {
        highlight.update(progress, countryFill, countryBorder);
        countryMoving ||= progress < 1;
      }
    }
    if (refreshBorders) {
      refreshBorders = false;
      updateBorders();
    }
    water.visible = countryHighlights.size > 0;
    for (const { mesh, line } of lines) {
      if (line.flowMs) mesh.material.dashOffset = (line.phase ?? 0) - (animated ? (now % line.flowMs) / line.flowMs * 0.38 : 0);
    }
    if (rings) {
      ringPositions.forEach((position, index) => {
        const pulse = animated ? (Math.sin(now / 520 + index * 0.37) + 1) / 2 : 0.3;
        scratch.position.copy(position);
        scratch.quaternion.setFromUnitVectors(unitZ, projected.copy(position).normalize());
        scratch.scale.setScalar(0.016 + pulse * 0.01);
        scratch.updateMatrix();
        rings!.setMatrixAt(index, scratch.matrix);
      });
      rings.instanceMatrix.needsUpdate = true;
    }
    renderer.render(scene, camera);

    const occupied: Array<{ x: number; y: number }> = [];
    for (const item of labelItems) {
      projectedRay.origin.copy(camera.position);
      projectedRay.direction.copy(item.position).sub(camera.position).normalize();
      const intersection = projectedRay.intersectSphere(globe, hitPoint);
      projected.copy(item.position).project(camera);
      const occluded = intersection && camera.position.distanceToSquared(intersection) < camera.position.distanceToSquared(item.position);
      const x = (projected.x + 1) * width / 2;
      const y = (1 - projected.y) * height / 2;
      // Resolve labels in stable order without measuring DOM on every animation frame.
      const hidden = !!occluded || x < 64 || x > width - 64 || y < 16 || y > height - 62
        || occupied.some(other => Math.abs(other.x - x) < 142 && Math.abs(other.y - y) < 30);
      if (item.element.hidden !== hidden) item.element.hidden = hidden;
      if (!hidden) {
        occupied.push({ x, y });
        item.element.style.transform = `translate(${x}px, ${y}px)`;
      }
    }
    if (cameraMove || controls.autoRotate || countryMoving || (animated && (cameraChanged || rings || lines.some(({ line }) => line.flowMs)))) requestRender();
  }

  function refreshPaths() {
    pathGlow.visible = false;
    for (const { mesh, line } of lines) {
      const muted = activeKey && line.onClick && line.key !== activeKey;
      const highlighted = !!line.onClick && line.key === activeKey;
      mesh.material.opacity = muted ? 0.13 : line.opacity ?? 1;
      mesh.material.linewidth = line.width + (highlighted ? 0.8 : 0);
      mesh.renderOrder = (line.flowMs ? 2 : 1) + (highlighted ? 2 : 0);
      if (highlighted && !line.flowMs) {
        pathGlow.geometry = mesh.geometry;
        glowMaterial.color.copy(mesh.material.color);
        glowMaterial.linewidth = line.width + 6;
        pathGlow.renderOrder = 2;
        pathGlow.visible = true;
      }
    }
    requestRender();
  }

  function setHover(next: GlobeHit | null, country?: GlobeCountry) {
    if (next === hover && country === countryHover) return;
    const previousKey = hover?.key ?? null;
    hover = next;
    countryHover = country;
    if (country) {
      if (!countryHighlights.has(country)) {
        const highlight = createCountryHighlight(country, countryMaskMaterial, landColor);
        countryHighlights.set(country, highlight);
        scene.add(highlight.mask, highlight.group);
        refreshBorders = true;
      }
      const label = document.createElement("span");
      label.className = "globe-country-name";
      label.textContent = countryDisplayName(country, getFormatLocale());
      tooltip.replaceChildren(label);
      tooltip.hidden = !label.textContent;
    } else {
      tooltip.innerHTML = next?.tooltip?.() ?? "";
      tooltip.hidden = !next?.tooltip;
    }
    canvas.style.cursor = next?.onClick ? "pointer" : "";
    const key = next?.key ?? null;
    if (key !== previousKey) onHover(key);
    requestRender();
  }

  function pick(event: { clientX: number; clientY: number }) {
    const rect = canvas.getBoundingClientRect();
    pointer.set((event.clientX - rect.left) * 2 / rect.width - 1, 1 - (event.clientY - rect.top) * 2 / rect.height);
    raycaster.setFromCamera(pointer, camera);
    const intersection = raycaster.ray.intersectSphere(globe, hitPoint);
    const limit = intersection ? camera.position.distanceTo(intersection) : Infinity;
    if (pins) {
      const point = raycaster.intersectObject(pins, false).find(hit => hit.distance <= limit);
      if (point?.instanceId !== undefined) return markers[point.instanceId];
    }
    const path = raycaster.intersectObjects(pickablePaths, false).find(hit => hit.distance <= limit);
    return path ? pathHits.get(path.object as Line2) ?? null : null;
  }

  const onDown = (event: PointerEvent) => {
    if (event.isPrimary && event.button === 0) down = new Vector2(event.clientX, event.clientY);
    hoverPointer = null;
    setHover(null);
    requestRender();
  };
  const onMove = (event: PointerEvent) => {
    if (event.buttons || event.pointerType === "touch") return;
    hoverPointer = { clientX: event.clientX, clientY: event.clientY };
    refreshHover = true;
    requestRender();
  };
  const onUp = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (down && Math.hypot(down.x - event.clientX, down.y - event.clientY) < 5) pick(event)?.onClick?.();
    down = null;
    onMove(event);
  };
  const clearPointer = () => { down = null; hoverPointer = null; setHover(null); requestRender(); };
  const startInteraction = () => { cameraMove = null; };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (down) return;
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1);
    if (!delta) return;
    zoomBy(Math.exp(Math.max(-160, Math.min(160, delta)) / 640));
  };
  const visibility = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    lastFrame = 0;
    requestRender();
  };
  const intersectionObserver = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    visibility();
  });
  intersectionObserver.observe(element);
  const contextLost = (event: Event) => { event.preventDefault(); onContextLost(); };
  document.addEventListener("visibilitychange", visibility);
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointerleave", clearPointer);
  canvas.addEventListener("pointercancel", clearPointer);
  canvas.addEventListener("wheel", onWheel, { capture: true, passive: false });
  canvas.addEventListener("webglcontextlost", contextLost);
  controls.addEventListener("start", startInteraction);
  controls.addEventListener("change", requestRender);

  function move(point: Vector3, distance: number, zoom = false) {
    if (!animated) {
      camera.position.copy(point.normalize().multiplyScalar(distance));
      controls.update();
      refreshHover = true;
    } else {
      cameraMove = { start: performance.now(), duration: zoom ? 210 : 520, zoom, from: camera.position.clone(), toDistance: distance,
        rotation: new Quaternion().setFromUnitVectors(camera.position.clone().normalize(), point.normalize()) };
    }
    requestRender();
  }

  function zoomBy(factor: number) {
    const distance = cameraMove?.zoom ? cameraMove.toDistance : camera.position.length();
    const next = Math.max(MIN_DISTANCE, Math.min(MAX_DISTANCE, distance * factor));
    if (next !== distance) move(camera.position.clone(), next, true);
  }

  function removePaths() {
    for (const { mesh } of lines) {
      overlays.remove(mesh);
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }

  return {
    view: {
      focus: (point: GlobeCoordinate, altitude: number) => move(globePosition(point), 1 + altitude),
      reset: () => move(globePosition(HOME), HOME_ALTITUDE + 1),
      zoom: (direction: number) => zoomBy(direction > 0 ? 0.9 : 1 / 0.9),
      position: () => camera.position.toArray(),
      restore: (position: [number, number, number]) => {
        const point = new Vector3(...position);
        move(point, point.length());
      },
    },
    resize(nextWidth: number, nextHeight: number) {
      width = nextWidth;
      height = nextHeight;
      camera.aspect = width / height;
      camera.fov = Math.min(95, 2 * Math.atan(Math.tan(23 * Math.PI / 180) / Math.min(1, camera.aspect)) * 180 / Math.PI);
      camera.updateProjectionMatrix();
      renderer.setDrawingBufferSize(width, height, globeRenderPixelRatio(width, height, window.devicePixelRatio));
      refreshHover = true;
      requestRender();
    },
    setSurface(countries: readonly GlobeCountry[], highlighted: (country: GlobeCountry) => boolean, primary: string, dark: boolean) {
      if (countries !== countryData) {
        countryData = countries;
        pickCountry = createCountryPicker(countries);
        refreshHover = true;
      }
      countryFill.set(primary).lerp(new Color(dark ? "#428bd0" : "#3583c5"), 0.64);
      countryBorder.set(primary).lerp(new Color(dark ? "#aae2ff" : "#1b5685"), 0.72);
      landColor.set(dark ? "#164568" : "#195276");
      texture?.dispose();
      texture = drawGlobeSurface(countries, highlighted, primary, dark, renderer.capabilities.maxTextureSize);
      if (texture) texture.anisotropy = Math.min(12, renderer.capabilities.getMaxAnisotropy());
      surface.map = texture;
      surface.color.set(texture ? "#ffffff" : "#123453");
      surface.needsUpdate = true;
      const hasCountries = countries.length > 0;
      if (waterTheme?.dark !== dark || waterTheme.hasCountries !== hasCountries) {
        waterTheme = { dark, hasCountries };
        waterTexture?.dispose();
        waterTexture = drawGlobeSurface(countries, highlighted, primary, dark, Math.min(renderer.capabilities.maxTextureSize, 2048), true);
        if (waterTexture && texture) waterTexture.anisotropy = texture.anisotropy;
        waterMaterial.map = waterTexture;
        waterMaterial.color.copy(surface.color);
        waterMaterial.needsUpdate = true;
      }
      clearBorders();
      borderEdges = Array.from(countryBorderEdges(countries, highlighted), edge => ({ edge, positions: globeEdgePositions(edge) }));
      const sizes = [0, 0];
      for (const { edge, positions } of borderEdges) sizes[Number(edge.highlighted)] += positions.length;
      borderMaterials[0].color.set(dark ? "#397aa1" : "#4690b7");
      borderMaterials[1].color.set("#86f2ff").lerp(new Color(primary), 0.12);
      borderLines = borderMaterials.map((material, index) => {
        const geometry = new LineSegmentsGeometry().setPositions(new Float32Array(sizes[index]));
        (geometry.getAttribute("instanceStart") as InterleavedBufferAttribute).data.setUsage(DynamicDrawUsage);
        const mesh = new LineSegments2(geometry, material);
        // The buffer is compacted as countries lift, so its initial bounds do not describe the visible world.
        mesh.frustumCulled = false;
        borders.add(mesh);
        return mesh;
      });
      refreshBorders = true;
      atmosphere.uniforms.tint.value.set("#36d3ff").lerp(new Color(primary), 0.1);
      atmosphere.uniforms.opacity.value = dark ? 0.72 : 0.66;
      requestRender();
    },
    setMarkers(next: GlobeMarker[], nextLabels: GlobeLabel[]) {
      if (pins) { overlays.remove(pins); pins.dispose(); }
      if (rings) { overlays.remove(rings); rings.dispose(); }
      markers = next;
      refreshHover = true;
      pins = new InstancedMesh(iconGeometry, iconMaterial, markers.length);
      const pulsing = markers.filter(marker => marker.pulse);
      rings = pulsing.length ? new InstancedMesh(ringGeometry, ringMaterial, pulsing.length) : undefined;
      ringPositions = pulsing.map(marker => globePosition(marker));
      const color = new Color();
      markers.forEach((marker, index) => {
        scratch.position.copy(globePosition(marker));
        scratch.quaternion.identity();
        scratch.scale.setScalar(marker.size);
        scratch.updateMatrix();
        pins!.setMatrixAt(index, scratch.matrix);
        pins!.setColorAt(index, color.set(marker.color));
      });
      if (rings) {
        rings.frustumCulled = false;
        pulsing.forEach((marker, index) => rings!.setColorAt(index, color.set(marker.color)));
        overlays.add(rings);
      }
      overlays.add(pins);
      labelItems = nextLabels.map(label => {
        const anchor = document.createElement("div");
        anchor.className = "globe-label-anchor";
        anchor.append(label.element());
        return { element: anchor, position: globePosition(label) };
      });
      labels.replaceChildren(...labelItems.map(label => label.element));
      requestRender();
    },
    setPaths(paths: GlobeLine[]) {
      pathGlow.visible = false;
      pathGlow.geometry = glowGeometry;
      removePaths();
      refreshHover = true;
      lines = paths.filter(path => path.coords.length > 1).map(line => {
        const geometry = new LineGeometry().setPositions(line.coords.flatMap(point => globePosition(point).toArray()));
        const material = new LineMaterial({ color: line.color, transparent: true, depthWrite: false,
          linewidth: line.width, dashed: !!line.flowMs, dashSize: 0.18, gapSize: 0.20 });
        const mesh = new Line2(geometry, material).computeLineDistances();
        overlays.add(mesh);
        return { mesh, line };
      });
      pathHits = new Map(lines.filter(({ line }) => line.tooltip).map(({ mesh, line }) => [mesh, line]));
      pickablePaths = [...pathHits.keys()];
      refreshPaths();
    },
    setInteraction(options: { activeKey: string | null; animated: boolean; autoRotate: boolean }) {
      animated = options.animated;
      controls.enableDamping = animated;
      if (!animated) cameraMove = null;
      autoRotate = options.autoRotate;
      activeKey = options.activeKey;
      refreshPaths();
    },
    dispose() {
      cancelAnimationFrame(frame);
      intersectionObserver.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      canvas.removeEventListener("webglcontextlost", contextLost);
      canvas.removeEventListener("wheel", onWheel, true);
      controls.dispose();
      geometry.dispose();
      surface.dispose();
      waterMaterial.dispose();
      countryMaskMaterial.dispose();
      atmosphere.dispose();
      texture?.dispose();
      waterTexture?.dispose();
      removePaths();
      clearBorders();
      for (const highlight of countryHighlights.values()) highlight.dispose();
      for (const material of borderMaterials) material.dispose();
      glowGeometry.dispose();
      glowMaterial.dispose();
      pins?.dispose();
      rings?.dispose();
      iconGeometry.dispose();
      iconMaterial.dispose();
      ringGeometry.dispose();
      ringMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      labels.replaceChildren();
    },
  };
}

export default function ThreeGlobe({ viewRef, size, countries, countryCodes, primary, dark, markers, paths, labels, activeKey = null, animated, autoRotate, onHover, onReady }: {
  viewRef: RefObject<ThreeGlobeView | undefined>;
  size: { width: number; height: number };
  countries: readonly GlobeCountry[];
  countryCodes: string;
  primary: string;
  dark: boolean;
  markers: GlobeMarker[];
  paths: GlobeLine[];
  labels?: GlobeLabel[];
  activeKey?: string | null;
  animated: boolean;
  autoRotate: boolean;
  onHover: (key: string | null) => void;
  onReady: (ready: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const labelLayer = useRef<HTMLDivElement>(null);
  const tooltip = useRef<HTMLDivElement>(null);
  const runtime = useRef<ReturnType<typeof createGlobe> | null>(null);
  const hoverHandler = useRef(onHover);
  const [contextLost, setContextLost] = useState(false);
  useEffect(() => { hoverHandler.current = onHover; }, [onHover]);
  useEffect(() => {
    const instance = createGlobe(container.current!, labelLayer.current!, tooltip.current!, key => hoverHandler.current(key), () => {
      onReady(false);
      setContextLost(true);
    });
    runtime.current = instance;
    viewRef.current = instance.view;
    onReady(true);
    return () => {
      runtime.current = null;
      viewRef.current = undefined;
      onReady(false);
      instance.dispose();
    };
  }, [onReady, viewRef]);
  useEffect(() => { runtime.current?.resize(size.width, size.height); }, [size]);
  useEffect(() => {
    const codes = new Set(countryCodes.split(","));
    runtime.current?.setSurface(countries, country => countryFeatureHasCode(country, codes), primary, dark);
  }, [countries, countryCodes, primary, dark]);
  useEffect(() => { runtime.current?.setMarkers(markers, labels ?? []); }, [markers, labels]);
  useEffect(() => { runtime.current?.setPaths(paths); }, [paths]);
  useEffect(() => { runtime.current?.setInteraction({ activeKey, animated, autoRotate }); }, [activeKey, animated, autoRotate]);

  if (contextLost) throw new Error("Three.js globe lost its WebGL context");
  return <div ref={container} className="absolute inset-0">
    <div ref={labelLayer} className="pointer-events-none absolute inset-0 z-[1] overflow-hidden" />
    <div ref={tooltip} hidden className="globe-tooltip-anchor absolute" />
  </div>;
}
