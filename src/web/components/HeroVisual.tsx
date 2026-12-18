import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { WORLD_LAND } from "./worldLand";

export type HeroAudience = "talent" | "hiring";

/** Animated hero visual that adapts to the chosen audience. */
export function HeroVisual({ audience }: { audience: HeroAudience }) {
  return audience === "talent" ? <GlobeScene /> : <TimeSavedScene />;
}

// ---------------------------------------------------------------------------
// Talent — interactive globe with real geography (drag sideways to spin;
// vertical gestures scroll the page)
// ---------------------------------------------------------------------------

const DEG = Math.PI / 180;
const VIEW_W = 640;
const VIEW_H = 560;
const CX = 320;
const CY = 280;
const R = 212;
const TILT = 0.3;

interface City {
  name: string;
  lat: number;
  lon: number;
  major?: boolean;
}

const CITIES: City[] = [
  { name: "London", lat: 51.5, lon: -0.1, major: true },
  { name: "New York", lat: 40.7, lon: -74.0, major: true },
  { name: "Berlin", lat: 52.5, lon: 13.4, major: true },
  { name: "Lagos", lat: 6.5, lon: 3.4, major: true },
  { name: "Dubai", lat: 25.2, lon: 55.3, major: true },
  { name: "Singapore", lat: 1.35, lon: 103.8, major: true },
  { name: "Sydney", lat: -33.9, lon: 151.2, major: true },
  { name: "São Paulo", lat: -23.5, lon: -46.6, major: true },
  { name: "Tokyo", lat: 35.7, lon: 139.7, major: true },
  { name: "Toronto", lat: 43.7, lon: -79.4 },
  { name: "Paris", lat: 48.9, lon: 2.35 },
  { name: "Cape Town", lat: -33.9, lon: 18.4 },
  { name: "Mumbai", lat: 19.1, lon: 72.9 },
  { name: "Mexico City", lat: 19.4, lon: -99.1 },
  { name: "Cairo", lat: 30.0, lon: 31.2 },
  { name: "Stockholm", lat: 59.3, lon: 18.1 },
  { name: "Nairobi", lat: -1.3, lon: 36.8 },
  { name: "Los Angeles", lat: 34.05, lon: -118.2 },
  { name: "Seoul", lat: 37.6, lon: 127.0 },
  { name: "Amsterdam", lat: 52.4, lon: 4.9 },
];

const ARC_PAIRS: Array<[string, string]> = [
  ["London", "New York"],
  ["London", "Berlin"],
  ["London", "Lagos"],
  ["London", "Dubai"],
  ["Dubai", "Singapore"],
  ["Singapore", "Sydney"],
  ["New York", "São Paulo"],
  ["Berlin", "Tokyo"],
  ["Toronto", "London"],
  ["Dubai", "Mumbai"],
  ["Lagos", "Nairobi"],
  ["Singapore", "Seoul"],
];

const CITY_CHIPS: Array<{ city: string; title: string; place: string; tag: string; tone: "vaultio" | "web"; dy: number }> = [
  { city: "London", title: "Account Executive", place: "London · hybrid", tag: "Vaultio", tone: "vaultio", dy: -28 },
  { city: "Berlin", title: "Backend Engineer", place: "Berlin · remote", tag: "Vaultio", tone: "vaultio", dy: 26 },
  { city: "São Paulo", title: "Data Analyst", place: "São Paulo · remote", tag: "Web lead", tone: "web", dy: 0 },
  { city: "New York", title: "Senior Product Designer", place: "Remote · worldwide", tag: "Vaultio", tone: "vaultio", dy: 30 },
  { city: "Singapore", title: "Product Manager", place: "Singapore · hybrid", tag: "Vaultio", tone: "vaultio", dy: -18 },
];

function cityVector(city: City): [number, number, number] {
  const lat = city.lat * DEG;
  const lon = city.lon * DEG;
  return [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)];
}

function projectVec(x: number, y: number, z: number, rotDeg: number) {
  const r = rotDeg * DEG;
  const xr = x * Math.cos(r) + z * Math.sin(r);
  const zr = -x * Math.sin(r) + z * Math.cos(r);
  const yT = y * Math.cos(TILT) - zr * Math.sin(TILT);
  const zT = y * Math.sin(TILT) + zr * Math.cos(TILT);
  return { x: CX + xr * R, y: CY - yT * R, z: zT };
}

function projectCity(city: City, rotDeg: number) {
  const [x, y, z] = cityVector(city);
  return projectVec(x, y, z, rotDeg);
}

// Precompute land polygon vertices as unit-sphere vectors (Natural Earth 110m).
const LAND_VECTORS: Float32Array[] = WORLD_LAND.map((flat) => {
  const count = flat.length / 2;
  const out = new Float32Array(count * 3);
  for (let i = 0, j = 0; i < flat.length; i += 2, j += 3) {
    const lon = flat[i] * DEG;
    const lat = flat[i + 1] * DEG;
    out[j] = Math.cos(lat) * Math.sin(lon);
    out[j + 1] = Math.sin(lat);
    out[j + 2] = Math.cos(lat) * Math.cos(lon);
  }
  return out;
});

const ARC_POINTS: Array<{ points: Float32Array; steps: number }> = ARC_PAIRS.map(([fromName, toName]) => {
  const from = CITIES.find((city) => city.name === fromName)!;
  const to = CITIES.find((city) => city.name === toName)!;
  const a = cityVector(from);
  const b = cityVector(to);
  const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
  const omega = Math.acos(dot);
  const steps = 42;
  const points = new Float32Array((steps + 1) * 3);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const s1 = omega === 0 ? 1 - t : Math.sin((1 - t) * omega) / Math.sin(omega);
    const s2 = omega === 0 ? t : Math.sin(t * omega) / Math.sin(omega);
    const lift = 1 + 0.15 * Math.sin(Math.PI * t);
    points[i * 3] = (s1 * a[0] + s2 * b[0]) * lift;
    points[i * 3 + 1] = (s1 * a[1] + s2 * b[1]) * lift;
    points[i * 3 + 2] = (s1 * a[2] + s2 * b[2]) * lift;
  }
  return { points, steps };
});

interface GlobeGradients {
  w: number;
  h: number;
  halo: CanvasGradient;
  sphere: CanvasGradient;
  landFill: CanvasGradient;
  edge: CanvasGradient;
  sheen: CanvasGradient;
}

// Gradients are created once per canvas size instead of every frame.
const GLOBE_GRAD_CACHE = new WeakMap<HTMLCanvasElement, GlobeGradients>();

function globeGradients(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement): GlobeGradients {
  const cached = GLOBE_GRAD_CACHE.get(canvas);
  if (cached && cached.w === canvas.width && cached.h === canvas.height) return cached;

  const halo = ctx.createRadialGradient(CX, CY, R * 0.6, CX, CY, R * 1.8);
  halo.addColorStop(0, "rgba(47,108,242,0.16)");
  halo.addColorStop(0.55, "rgba(47,108,242,0.06)");
  halo.addColorStop(1, "rgba(47,108,242,0)");

  const sphere = ctx.createRadialGradient(CX - R * 0.34, CY - R * 0.38, R * 0.1, CX, CY, R * 1.05);
  sphere.addColorStop(0, "#ffffff");
  sphere.addColorStop(0.42, "#eef4ff");
  sphere.addColorStop(0.78, "#d5e4fc");
  sphere.addColorStop(1, "#b4cff5");

  const landFill = ctx.createLinearGradient(CX - R, CY - R, CX + R, CY + R);
  landFill.addColorStop(0, "#5b93ff");
  landFill.addColorStop(0.55, "#3370f2");
  landFill.addColorStop(1, "#245ad2");

  const edge = ctx.createRadialGradient(CX, CY, R * 0.55, CX, CY, R);
  edge.addColorStop(0, "rgba(27,76,199,0)");
  edge.addColorStop(0.75, "rgba(27,76,199,0.06)");
  edge.addColorStop(1, "rgba(27,76,199,0.22)");

  const sheen = ctx.createRadialGradient(CX - R * 0.36, CY - R * 0.42, 0, CX - R * 0.36, CY - R * 0.42, R * 0.9);
  sheen.addColorStop(0, "rgba(255,255,255,0.5)");
  sheen.addColorStop(0.5, "rgba(255,255,255,0.08)");
  sheen.addColorStop(1, "rgba(255,255,255,0)");

  const next: GlobeGradients = { w: canvas.width, h: canvas.height, halo, sphere, landFill, edge, sheen };
  GLOBE_GRAD_CACHE.set(canvas, next);
  return next;
}

function renderGlobe(canvas: HTMLCanvasElement, rotDeg: number, timeMs: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scaleX = canvas.width / VIEW_W;
  const scaleY = canvas.height / VIEW_H;
  ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
  ctx.clearRect(0, 0, VIEW_W, VIEW_H);

  const gradients = globeGradients(ctx, canvas);

  const r = rotDeg * DEG;
  const cosR = Math.cos(r);
  const sinR = Math.sin(r);
  const cosT = Math.cos(TILT);
  const sinT = Math.sin(TILT);
  const rotate = (x: number, y: number, z: number) => {
    const xr = x * cosR + z * sinR;
    const zr = -x * sinR + z * cosR;
    return { x: xr, y: y * cosT - zr * sinT, z: y * sinT + zr * cosT };
  };

  // Soft halo behind the sphere.
  ctx.fillStyle = gradients.halo;
  ctx.beginPath();
  ctx.arc(CX, CY, R * 1.8, 0, Math.PI * 2);
  ctx.fill();

  // Ocean sphere.
  ctx.fillStyle = gradients.sphere;
  ctx.beginPath();
  ctx.arc(CX, CY, R, 0, Math.PI * 2);
  ctx.fill();

  const strokeGraticule = (color: string, lineWidth: number) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = "round";
    for (let lon = -180; lon < 180; lon += 30) {
      ctx.beginPath();
      let pen = false;
      for (let lat = -84; lat <= 84; lat += 6) {
        const la = lat * DEG;
        const lo = lon * DEG;
        const v = rotate(Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo));
        if (v.z > 0.02) {
          const sx = CX + v.x * R;
          const sy = CY - v.y * R;
          if (pen) ctx.lineTo(sx, sy);
          else { ctx.moveTo(sx, sy); pen = true; }
        } else {
          pen = false;
        }
      }
      ctx.stroke();
    }
    for (let lat = -60; lat <= 60; lat += 30) {
      ctx.beginPath();
      let pen = false;
      for (let lon = -180; lon <= 180; lon += 6) {
        const la = lat * DEG;
        const lo = lon * DEG;
        const v = rotate(Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo));
        if (v.z > 0.02) {
          const sx = CX + v.x * R;
          const sy = CY - v.y * R;
          if (pen) ctx.lineTo(sx, sy);
          else { ctx.moveTo(sx, sy); pen = true; }
        } else {
          pen = false;
        }
      }
      ctx.stroke();
    }
  };

  // Ocean graticule.
  strokeGraticule("rgba(47,108,242,0.2)", 1);

  // Real land masses, clipped to the visible hemisphere.
  ctx.fillStyle = gradients.landFill;
  ctx.strokeStyle = "rgba(255,255,255,0.4)";
  ctx.lineWidth = 0.7;
  ctx.lineJoin = "round";

  for (const ring of LAND_VECTORS) {
    const n = ring.length / 3;
    const vx = new Float32Array(n);
    const vy = new Float32Array(n);
    const vz = new Float32Array(n);
    let anyVisible = false;
    for (let i = 0; i < n; i++) {
      const v = rotate(ring[i * 3], ring[i * 3 + 1], ring[i * 3 + 2]);
      vx[i] = v.x;
      vy[i] = v.y;
      vz[i] = v.z;
      if (v.z >= 0) anyVisible = true;
    }
    if (!anyVisible) continue;

    const pts: number[] = [];
    const pushPoint = (x: number, y: number) => {
      pts.push(CX + x * R, CY - y * R);
    };
    const intersect = (i: number, j: number): [number, number] => {
      const t = vz[i] / (vz[i] - vz[j]);
      const ix = vx[i] + (vx[j] - vx[i]) * t;
      const iy = vy[i] + (vy[j] - vy[i]) * t;
      const len = Math.hypot(ix, iy) || 1;
      return [ix / len, iy / len];
    };
    const pushHorizonArc = (from: [number, number], to: [number, number]) => {
      const a0 = Math.atan2(from[1], from[0]);
      const a1 = Math.atan2(to[1], to[0]);
      let diff = a1 - a0;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      const steps = Math.max(2, Math.ceil(Math.abs(diff) / 0.12));
      for (let s = 1; s < steps; s++) {
        const a = a0 + (diff * s) / steps;
        pushPoint(Math.cos(a), Math.sin(a));
      }
    };

    let lastExit: [number, number] | null = null;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const aIn = vz[i] >= 0;
      const bIn = vz[j] >= 0;
      if (aIn) pushPoint(vx[i], vy[i]);
      if (aIn !== bIn) {
        const crossing = intersect(i, j);
        if (!aIn && bIn) {
          if (lastExit) pushHorizonArc(lastExit, crossing);
          pushPoint(crossing[0], crossing[1]);
          lastExit = null;
        } else {
          pushPoint(crossing[0], crossing[1]);
          lastExit = crossing;
        }
      }
    }
    if (pts.length < 6) continue;
    ctx.beginPath();
    ctx.moveTo(pts[0], pts[1]);
    for (let k = 2; k < pts.length; k += 2) ctx.lineTo(pts[k], pts[k + 1]);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }

  // Subtle graticule over land for the classic globe look.
  strokeGraticule("rgba(255,255,255,0.16)", 0.9);

  // Shading: edge darkening + top-left sheen + rim.
  ctx.fillStyle = gradients.edge;
  ctx.beginPath();
  ctx.arc(CX, CY, R, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = gradients.sheen;
  ctx.beginPath();
  ctx.arc(CX, CY, R, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = "#a9c4f2";
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(CX, CY, R, 0, Math.PI * 2);
  ctx.stroke();

  // Connection arcs (animated dashes).
  ctx.save();
  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.lineWidth = 1.5;
  ctx.lineCap = "round";
  ctx.setLineDash([5, 7]);
  ctx.lineDashOffset = -(timeMs / 1000) * 18;
  ctx.shadowColor = "rgba(13,27,46,0.45)";
  ctx.shadowBlur = 3;
  for (const arc of ARC_POINTS) {
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i <= arc.steps; i++) {
      const v = rotate(arc.points[i * 3], arc.points[i * 3 + 1], arc.points[i * 3 + 2]);
      if (v.z > 0.02) {
        const sx = CX + v.x * R;
        const sy = CY - v.y * R;
        if (pen) ctx.lineTo(sx, sy);
        else { ctx.moveTo(sx, sy); pen = true; }
      } else {
        pen = false;
      }
    }
    ctx.stroke();
  }
  ctx.restore();

  // City markers with pulse rings.
  for (const city of CITIES) {
    const p = projectCity(city, rotDeg);
    if (p.z <= 0.04) continue;
    const alpha = Math.min(1, 0.35 + p.z * 0.85);
    if (city.major) {
      const phase = ((timeMs / 2600) + (city.lon + 180) * 0.004) % 1;
      const pr = (city.name === "London" ? 9 : 7) * (0.5 + phase * 1.6);
      ctx.strokeStyle = `rgba(255,255,255,${(1 - phase) * 0.65 * alpha})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(p.x, p.y, pr, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.fillStyle = `rgba(255,255,255,${alpha})`;
    ctx.strokeStyle = `rgba(27,76,199,${0.85 * alpha})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(p.x, p.y, city.major ? 4 : 2.7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
}

function GlobeScene() {
  const [rot, setRot] = useState(-18);
  const [dragging, setDragging] = useState(false);
  const [hasDragged, setHasDragged] = useState(false);
  const rotRef = useRef(rot);
  const velRef = useRef(0);
  const draggingRef = useRef(false);
  const lastXRef = useRef(0);
  const lastTRef = useRef(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const visibleRef = useRef(true);

  // Only animate while the scene is actually on screen.
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => { visibleRef.current = entries.some((entry) => entry.isIntersecting); },
      { rootMargin: "120px" },
    );
    observer.observe(wrap);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let raf = 0;
    let last = performance.now();
    let lastPaint = 0;
    let lastFrame = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      // Offscreen or backgrounded: skip all work (rotation resumes on return).
      if (!visibleRef.current || document.hidden) {
        last = now;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      if (!draggingRef.current) {
        if (Math.abs(velRef.current) > 1) {
          rotRef.current += velRef.current * dt;
          velRef.current *= Math.pow(0.9, dt * 60);
        } else {
          velRef.current = 0;
          if (!reduce) rotRef.current += 4 * dt;
        }
      }
      // The globe turns 4°/s — 30fps is indistinguishable and halves the
      // per-frame polygon/graticule cost.
      if (now - lastFrame >= 33) {
        lastFrame = now;
        renderGlobe(canvas, rotRef.current, reduce ? 0 : now);
        // Overlay chips/labels only need ~10fps to track a slow rotation.
        if (now - lastPaint > 100) {
          lastPaint = now;
          setRot(rotRef.current);
        }
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    draggingRef.current = true;
    setDragging(true);
    setHasDragged(true);
    lastXRef.current = event.clientX;
    lastTRef.current = performance.now();
    velRef.current = 0;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    const now = performance.now();
    const dx = event.clientX - lastXRef.current;
    const dt = Math.max(1, now - lastTRef.current) / 1000;
    lastXRef.current = event.clientX;
    lastTRef.current = now;
    const delta = dx * 0.45;
    rotRef.current += delta;
    velRef.current = 0.7 * (delta / dt) + 0.3 * velRef.current;
    setRot(rotRef.current);
  }

  function endDrag() {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
  }

  const views = useMemo(() => CITIES.map((city) => ({ city, p: projectCity(city, rot) })), [rot]);
  const viewByName = useMemo(() => new Map(views.map((view) => [view.city.name, view])), [views]);
  const visibleChips = CITY_CHIPS.flatMap((chip) => {
    const view = viewByName.get(chip.city);
    if (!view || view.p.z < 0.4) return [];
    return [{
      chip,
      p: view.p,
      side: view.p.x >= CX ? "right" : "left",
      opacity: Math.max(0, Math.min(1, (view.p.z - 0.4) / 0.2)),
    }];
  });
  const chipCities = new Set(visibleChips.map((item) => item.chip.city));

  return (
    <div className="lp-globe-scene">
      <div className="lp-scene-top">
        <span className="lp-live-pill"><i aria-hidden="true" /> Live</span>
        <span className="lp-scene-caption">Xeera is searching the whole world for your next role</span>
        <span className="lp-scene-legend">
          <span><i className="lp-legend-dot lp-legend-vaultio" aria-hidden="true" /> Vaultio job</span>
          <span><i className="lp-legend-dot lp-legend-web" aria-hidden="true" /> Web lead</span>
        </span>
      </div>

      <div
        ref={wrapRef}
        className={`lp-globe-wrap${dragging ? " lp-globe-dragging" : ""}`}
        role="img"
        aria-label="Interactive globe of world geography showing cities where Xeera is searching for jobs. Drag sideways to spin it."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={endDrag}
      >
        <div className="lp-globe-glow" aria-hidden="true" />
        <canvas ref={canvasRef} className="lp-globe-canvas" aria-hidden="true" />

        <div className="lp-globe-overlay" aria-hidden="true">
          {views
            .filter((view) => view.city.major && view.p.z > 0.2 && !chipCities.has(view.city.name))
            .map((view) => {
              const side = view.p.x >= CX ? "right" : "left";
              const depthOpacity = Math.max(0, Math.min(1, (view.p.z - 0.2) / 0.3));
              return (
                <span
                  key={view.city.name}
                  className={`lp-city-label lp-city-label-${side}`}
                  style={{
                    left: `${(view.p.x / VIEW_W) * 100}%`,
                    top: `${(view.p.y / VIEW_H) * 100}%`,
                    opacity: depthOpacity,
                  }}
                >
                  {view.city.name}
                </span>
              );
            })}

          {visibleChips.map(({ chip, p, side, opacity }) => (
            <span
              key={chip.city}
              className={`lp-city-chip lp-city-chip-${side}${chip.tone === "web" ? " lp-city-chip-web" : ""}`}
              style={{
                left: `${(p.x / VIEW_W) * 100}%`,
                top: `calc(${(p.y / VIEW_H) * 100}% + ${chip.dy}px)`,
                opacity,
              }}
            >
              <i className="lp-chip-pin" />
              <span className="lp-chip-text">
                <b>{chip.title}</b>
                <em>{chip.place}</em>
              </span>
              <span className="lp-chip-tag">{chip.tag}</span>
            </span>
          ))}
        </div>
      </div>

      <div className="lp-globe-hint" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
          <path d="M8 12h8" />
          <path d="m4 12 3-3m-3 3 3 3" />
          <path d="m20 12-3-3m3 3-3 3" />
        </svg>
        <span>{hasDragged ? "Keep dragging to spin the globe — scroll to read on" : "Drag sideways to spin the globe · scroll to read on"}</span>
      </div>

      <div className="lp-scene-foot">
        <span className="lp-scene-pill"><i aria-hidden="true" /> Vaultio jobs first</span>
        <span className="lp-scene-pill"><i aria-hidden="true" /> Web leads labelled unverified</span>
        <span className="lp-scene-pill"><i aria-hidden="true" /> Citations on every claim</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Hiring — Vaultio's ScreeningCalculator layout with an hourglass
// ---------------------------------------------------------------------------

function RangeField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="lp-field">
      <span className="lp-field-top">
        <span className="lp-field-label">{label}</span>
        <span className="lp-field-value">{value}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(event) => onChange(Number(event.currentTarget.value))}
        style={{ "--lp-range-progress": `${((value - min) / (max - min)) * 100}%` } as CSSProperties}
        className="lp-range"
        aria-label={label}
      />
    </label>
  );
}

// --- Interactive realistic hourglass ----------------------------------------
// A canvas-drawn glass hourglass with a draining top bulb (level falls, a
// funnel forms near the neck), a thin falling stream, and a bottom sand pile
// simulated as a height field that settles at an angle of repose. Click/tap,
// drag sideways, or use Enter / Arrow keys to flip it.

const HG_CX = 60;
const HG_NECK_Y = 60;
const HG_TOP_Y = 15.5;
const HG_BOTTOM_Y = 104.5;
const HG_FLOOR_Y = 104.1;
const HG_NECK_HALF = 3.2;
const HG_BULB_HALF = 36.6;
const HG_WALL_INSET = 0.5;
const HG_COLS = 73;
const HG_DX = (2 * (HG_BULB_HALF - HG_WALL_INSET)) / (HG_COLS - 1);
const HG_SLOPE = 0.62;
const HG_DRAIN_SECONDS = 16;
const HG_EMPTY_HOLD_SECONDS = 1.3;
const HG_FLIP_MS = 680;

function hgHalfWidth(y: number): number {
  const distance = y <= HG_NECK_Y ? HG_NECK_Y - y : y - HG_NECK_Y;
  const t = Math.max(0, Math.min(1, distance / (HG_NECK_Y - HG_TOP_Y)));
  return HG_NECK_HALF + (HG_BULB_HALF - HG_NECK_HALF) * (1 - Math.pow(1 - t, 1.8));
}

function hgInnerHalfWidth(y: number): number {
  return Math.max(0.4, hgHalfWidth(y) - HG_WALL_INSET);
}

/** Silhouette of the whole glass (both bulbs pinched at the neck). */
function hgGlassPath(ctx: CanvasRenderingContext2D): void {
  ctx.beginPath();
  ctx.moveTo(HG_CX - HG_BULB_HALF, HG_TOP_Y);
  for (let y = HG_TOP_Y; y <= HG_NECK_Y; y += 0.75) ctx.lineTo(HG_CX - hgHalfWidth(y), y);
  for (let y = HG_NECK_Y + 0.75; y <= HG_BOTTOM_Y; y += 0.75) ctx.lineTo(HG_CX - hgHalfWidth(y), y);
  ctx.lineTo(HG_CX + HG_BULB_HALF, HG_BOTTOM_Y);
  for (let y = HG_BOTTOM_Y - 0.75; y >= HG_NECK_Y; y -= 0.75) ctx.lineTo(HG_CX + hgHalfWidth(y), y);
  for (let y = HG_NECK_Y - 0.75; y >= HG_TOP_Y; y -= 0.75) ctx.lineTo(HG_CX + hgHalfWidth(y), y);
  ctx.closePath();
}

/** Interior of the upper bulb (used to clip the top sand). */
function hgTopBulbPath(ctx: CanvasRenderingContext2D): void {
  ctx.beginPath();
  ctx.moveTo(HG_CX - hgInnerHalfWidth(HG_TOP_Y), HG_TOP_Y);
  for (let y = HG_TOP_Y; y <= HG_NECK_Y; y += 0.75) ctx.lineTo(HG_CX - hgInnerHalfWidth(y), y);
  ctx.lineTo(HG_CX, HG_NECK_Y);
  for (let y = HG_NECK_Y; y >= HG_TOP_Y; y -= 0.75) ctx.lineTo(HG_CX + hgInnerHalfWidth(y), y);
  ctx.closePath();
}

/** Interior of the lower bulb (used to clip the bottom sand pile). */
function hgBottomBulbPath(ctx: CanvasRenderingContext2D): void {
  ctx.beginPath();
  ctx.moveTo(HG_CX - hgInnerHalfWidth(HG_NECK_Y), HG_NECK_Y);
  for (let y = HG_NECK_Y; y <= HG_BOTTOM_Y; y += 0.75) ctx.lineTo(HG_CX - hgInnerHalfWidth(y), y);
  ctx.lineTo(HG_CX + hgInnerHalfWidth(HG_BOTTOM_Y), HG_BOTTOM_Y);
  for (let y = HG_BOTTOM_Y; y >= HG_NECK_Y; y -= 0.75) ctx.lineTo(HG_CX + hgInnerHalfWidth(y), y);
  ctx.closePath();
}

interface HgSim {
  /** Fraction of the sand still in the upper bulb. */
  r: number;
  /** Bottom pile height per column (units above the floor). */
  h: Float32Array;
  /** Maximum column height allowed by the curved glass wall. */
  maxH: Float32Array;
  /** Horizontal centre of each column. */
  colX: Float32Array;
  /** Sum of maxH * dx — one full bulb of sand. */
  volume: number;
  /** Seconds spent empty while waiting to flip itself over. */
  hold: number;
}

function createHgSim(): HgSim {
  const h = new Float32Array(HG_COLS);
  const maxH = new Float32Array(HG_COLS);
  const colX = new Float32Array(HG_COLS);
  let volume = 0;
  for (let i = 0; i < HG_COLS; i++) {
    const x = HG_CX - (HG_BULB_HALF - HG_WALL_INSET) + i * HG_DX;
    colX[i] = x;
    const dx = Math.abs(x - HG_CX);
    let ceiling = HG_FLOOR_Y;
    for (let y = HG_NECK_Y; y <= HG_FLOOR_Y; y += 0.25) {
      if (hgHalfWidth(y) - HG_WALL_INSET >= dx) {
        ceiling = y;
        break;
      }
    }
    maxH[i] = Math.max(0, HG_FLOOR_Y - ceiling);
    volume += maxH[i] * HG_DX;
  }
  return { r: 1, h, maxH, colX, volume, hold: 0 };
}

/** Let the pile slump toward its angle of repose and push overflow off the glass walls. */
function relaxHg(sim: HgSim, passes: number): void {
  const { h, maxH } = sim;
  const threshold = HG_SLOPE * HG_DX;
  for (let pass = 0; pass < passes; pass++) {
    for (let i = 0; i < HG_COLS - 1; i++) {
      const diff = h[i] - h[i + 1];
      if (diff > threshold) {
        const move = (diff - threshold) * 0.32;
        h[i] -= move;
        h[i + 1] += move;
      } else if (-diff > threshold) {
        const move = (-diff - threshold) * 0.32;
        h[i + 1] -= move;
        h[i] += move;
      }
    }
    for (let i = 0; i < HG_COLS; i++) {
      if (h[i] > maxH[i]) {
        const excess = h[i] - maxH[i];
        h[i] = maxH[i];
        const left = i > 0 ? i - 1 : -1;
        const right = i < HG_COLS - 1 ? i + 1 : -1;
        if (left >= 0 && right >= 0) {
          h[left] += excess * 0.5;
          h[right] += excess * 0.5;
        } else if (left >= 0) {
          h[left] += excess;
        } else if (right >= 0) {
          h[right] += excess;
        }
      }
    }
  }
}

function hgBottomFraction(sim: HgSim): number {
  let sum = 0;
  for (let i = 0; i < HG_COLS; i++) sum += sim.h[i] * HG_DX;
  return sum / sim.volume;
}

/** Grow a settled cone pile holding `fraction` of one bulb of sand. */
function seedHgPile(sim: HgSim, fraction: number): void {
  sim.h.fill(0);
  const target = Math.max(0, Math.min(1, fraction)) * sim.volume;
  const mid = (HG_COLS - 1) / 2;
  const chunk = HG_DX * 1.4;
  let added = 0;
  while (added < target - 1e-4) {
    const add = Math.min(chunk, target - added);
    sim.h[mid] += add / HG_DX;
    added += add;
    relaxHg(sim, 8);
  }
  relaxHg(sim, 20);
}

const HG_TOP_AREA = (() => {
  let area = 0;
  let prevW = 2 * hgInnerHalfWidth(HG_NECK_Y);
  for (let y = HG_NECK_Y - 0.5; y >= HG_TOP_Y - 0.001; y -= 0.5) {
    const w = 2 * hgInnerHalfWidth(y);
    area += ((prevW + w) / 2) * 0.5;
    prevW = w;
  }
  return area;
})();

/** Vertical level of the top sand surface for a remaining fraction r. */
function hgTopLevel(r: number): number {
  const target = Math.max(0, Math.min(1, r)) * HG_TOP_AREA;
  let area = 0;
  let prevY = HG_NECK_Y;
  let prevW = 2 * hgInnerHalfWidth(HG_NECK_Y);
  for (let y = HG_NECK_Y - 0.5; y >= HG_TOP_Y - 0.001; y -= 0.5) {
    const w = 2 * hgInnerHalfWidth(y);
    const seg = ((prevW + w) / 2) * (prevY - y);
    if (area + seg >= target) {
      const rate = seg / (prevY - y);
      return prevY - (rate > 0 ? (target - area) / rate : 0);
    }
    area += seg;
    prevY = y;
    prevW = w;
  }
  return HG_TOP_Y;
}

/** Surface curve of the top sand: flat-ish level plus a funnel dip near the neck. */
function hgTopSurfaceY(x: number, level: number): number {
  const above = Math.max(0, HG_NECK_Y - level);
  const funnel = Math.max(0, Math.min(1, (22 - above) / 22));
  const sigma = 3.4 + above * 0.55;
  const dx = x - HG_CX;
  const dip = above * 0.95 * funnel * Math.exp(-(dx * dx) / (2 * sigma * sigma));
  return Math.min(HG_NECK_Y - 0.35, level + dip);
}

function Hourglass() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const button = buttonRef.current;
    if (!canvas || !button) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const sim = createHgSim();
    seedHgPile(sim, 0.24);
    sim.r = 0.76;

    const reduced = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const motion = {
      rotation: 0,
      tilt: 0,
      flip: null as null | { startRotation: number; direction: 1 | -1; startedAt: number; duration: number; swapped: boolean },
    };
    let raf = 0;
    let last = 0;
    let disposed = false;
    let onScreen = true;

    // Stop simulating/painting while the hourglass is scrolled out of view.
    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        (entries) => { onScreen = entries.some((entry) => entry.isIntersecting); },
        { rootMargin: "100px" },
      );
      observer.observe(button);
    }

    function resizeIfNeeded(): void {
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const cssSize = canvas!.clientWidth || 112;
      const target = Math.max(1, Math.round(cssSize * dpr));
      if (canvas!.width !== target || canvas!.height !== target) {
        canvas!.width = target;
        canvas!.height = target;
      }
    }

    function swapBulbs(): void {
      const oldTop = sim.r;
      const bottomFraction = Math.max(0, Math.min(1, hgBottomFraction(sim)));
      sim.r = bottomFraction;
      seedHgPile(sim, oldTop);
      sim.hold = 0;
    }

    function drawGlassFill(): void {
      hgGlassPath(ctx!);
      const glass = ctx!.createLinearGradient(HG_CX - HG_BULB_HALF, 0, HG_CX + HG_BULB_HALF, 0);
      glass.addColorStop(0, "rgba(248, 251, 255, 0.96)");
      glass.addColorStop(0.5, "rgba(228, 238, 252, 0.9)");
      glass.addColorStop(1, "rgba(249, 252, 255, 0.96)");
      ctx!.fillStyle = glass;
      ctx!.fill();
    }

    function drawTopSand(time: number): void {
      if (sim.r <= 0.0005) return;
      const level = hgTopLevel(sim.r);
      ctx!.save();
      hgTopBulbPath(ctx!);
      ctx!.clip();
      ctx!.beginPath();
      ctx!.moveTo(HG_CX - 44, HG_TOP_Y - 2);
      for (let x = HG_CX - 44; x <= HG_CX + 44; x += 1) {
        ctx!.lineTo(x, hgTopSurfaceY(x, level));
      }
      ctx!.lineTo(HG_CX + 44, HG_NECK_Y + 2);
      ctx!.lineTo(HG_CX - 44, HG_NECK_Y + 2);
      ctx!.closePath();
      const sand = ctx!.createLinearGradient(0, HG_TOP_Y, 0, HG_NECK_Y);
      sand.addColorStop(0, "#f8d38a");
      sand.addColorStop(0.55, "#ecb253");
      sand.addColorStop(1, "#d9932f");
      ctx!.fillStyle = sand;
      ctx!.fill();
      // Bright rim along the sand surface, plus a soft drifting shimmer.
      ctx!.beginPath();
      for (let x = HG_CX - 44; x <= HG_CX + 44; x += 1) {
        const y = hgTopSurfaceY(x, level);
        if (x === HG_CX - 44) ctx!.moveTo(x, y);
        else ctx!.lineTo(x, y);
      }
      ctx!.strokeStyle = "rgba(254, 233, 188, 0.9)";
      ctx!.lineWidth = 1.25;
      ctx!.lineJoin = "round";
      ctx!.stroke();
      const glint = 0.5 + 0.5 * Math.sin(time * 1.4);
      ctx!.fillStyle = `rgba(255, 246, 224, ${0.08 + glint * 0.08})`;
      ctx!.beginPath();
      ctx!.ellipse(HG_CX - 10, Math.max(HG_TOP_Y + 3, level - 3), 14, 2.2, -0.08, 0, Math.PI * 2);
      ctx!.fill();
      ctx!.restore();
    }

    function drawBottomSand(): void {
      ctx!.save();
      hgBottomBulbPath(ctx!);
      ctx!.clip();
      const firstX = sim.colX[0] - HG_DX / 2;
      const lastX = sim.colX[HG_COLS - 1] + HG_DX / 2;
      ctx!.beginPath();
      ctx!.moveTo(firstX, HG_FLOOR_Y - sim.h[0]);
      for (let i = 1; i < HG_COLS; i++) ctx!.lineTo(sim.colX[i], HG_FLOOR_Y - sim.h[i]);
      ctx!.lineTo(lastX, HG_FLOOR_Y - sim.h[HG_COLS - 1]);
      ctx!.lineTo(lastX, HG_FLOOR_Y + 1.5);
      ctx!.lineTo(firstX, HG_FLOOR_Y + 1.5);
      ctx!.closePath();
      const sand = ctx!.createLinearGradient(0, 64, 0, HG_BOTTOM_Y);
      sand.addColorStop(0, "#f9d792");
      sand.addColorStop(0.55, "#eeb555");
      sand.addColorStop(1, "#c9832a");
      ctx!.fillStyle = sand;
      ctx!.fill();
      ctx!.beginPath();
      ctx!.moveTo(sim.colX[0], HG_FLOOR_Y - sim.h[0]);
      for (let i = 1; i < HG_COLS; i++) ctx!.lineTo(sim.colX[i], HG_FLOOR_Y - sim.h[i]);
      ctx!.strokeStyle = "rgba(254, 234, 190, 0.88)";
      ctx!.lineWidth = 1.15;
      ctx!.lineJoin = "round";
      ctx!.stroke();
      ctx!.restore();
    }

    function drawStream(time: number): void {
      if (sim.r <= 0.0005) return;
      const mid = (HG_COLS - 1) / 2;
      const apex = HG_FLOOR_Y - sim.h[mid];
      const bottom = Math.max(HG_NECK_Y + 1, apex);
      ctx!.beginPath();
      ctx!.moveTo(HG_CX - 0.55, HG_NECK_Y - 0.5);
      ctx!.lineTo(HG_CX + 0.55, HG_NECK_Y - 0.5);
      ctx!.lineTo(HG_CX + 0.95, bottom);
      ctx!.lineTo(HG_CX - 0.95, bottom);
      ctx!.closePath();
      const stream = ctx!.createLinearGradient(0, HG_NECK_Y, 0, bottom);
      stream.addColorStop(0, "rgba(240, 184, 88, 0.98)");
      stream.addColorStop(1, "rgba(214, 146, 46, 0.92)");
      ctx!.fillStyle = stream;
      ctx!.fill();
      ctx!.strokeStyle = "rgba(255, 240, 208, 0.6)";
      ctx!.lineWidth = 0.35;
      ctx!.beginPath();
      ctx!.moveTo(HG_CX, HG_NECK_Y);
      ctx!.lineTo(HG_CX, bottom);
      ctx!.stroke();
      if (bottom - HG_NECK_Y > 3) {
        for (let k = 0; k < 4; k++) {
          const p = (time * 1.9 + k * 0.27) % 1;
          const gy = HG_NECK_Y + p * (bottom - HG_NECK_Y);
          const gx = HG_CX + Math.sin(time * 5 + k * 1.7) * 0.45;
          ctx!.fillStyle = "rgba(253, 227, 170, 0.95)";
          ctx!.fillRect(gx - 0.4, gy, 0.8, 1.5);
        }
      }
    }

    function drawGlassFront(): void {
      hgGlassPath(ctx!);
      ctx!.strokeStyle = "#a9bcdb";
      ctx!.lineWidth = 2.2;
      ctx!.lineJoin = "round";
      ctx!.stroke();

      // Soft inner glass sheen.
      hgGlassPath(ctx!);
      ctx!.strokeStyle = "rgba(255, 255, 255, 0.55)";
      ctx!.lineWidth = 0.9;
      ctx!.stroke();

      // Specular highlights on the upper-left and lower-right curves.
      ctx!.beginPath();
      ctx!.moveTo(33.5, 22);
      ctx!.bezierCurveTo(33.5, 34, 43, 45, 52.5, 53.5);
      ctx!.strokeStyle = "rgba(255, 255, 255, 0.92)";
      ctx!.lineWidth = 2.4;
      ctx!.lineCap = "round";
      ctx!.stroke();
      ctx!.beginPath();
      ctx!.moveTo(86.5, 96);
      ctx!.bezierCurveTo(86.5, 86, 78, 77, 69, 69);
      ctx!.strokeStyle = "rgba(255, 255, 255, 0.6)";
      ctx!.lineWidth = 2;
      ctx!.stroke();

      // Neck shimmer.
      ctx!.beginPath();
      ctx!.ellipse(HG_CX, HG_NECK_Y, 4.2, 0.95, 0, 0, Math.PI * 2);
      ctx!.fillStyle = "rgba(255, 255, 255, 0.55)";
      ctx!.fill();
    }

    function drawCaps(): void {
      const cap = (y: number) => {
        const grad = ctx!.createLinearGradient(0, y, 0, y + 9);
        grad.addColorStop(0, "#26374f");
        grad.addColorStop(0.5, "#182740");
        grad.addColorStop(1, "#0e192c");
        ctx!.beginPath();
        ctx!.roundRect(22, y, 76, 9, 4.5);
        ctx!.fillStyle = grad;
        ctx!.fill();
        ctx!.beginPath();
        ctx!.roundRect(46.5, y + 3.1, 27, 2.2, 1.1);
        ctx!.fillStyle = "rgba(92, 143, 255, 0.92)";
        ctx!.fill();
        ctx!.beginPath();
        ctx!.moveTo(28, y + 2.2);
        ctx!.lineTo(60, y + 2.2);
        ctx!.strokeStyle = "rgba(255, 255, 255, 0.14)";
        ctx!.lineWidth = 0.8;
        ctx!.lineCap = "round";
        ctx!.stroke();
      };
      cap(5);
      cap(106);
    }

    function renderFrame(now: number, rotation: number): void {
      resizeIfNeeded();
      const scale = canvas!.width / 120;
      ctx!.setTransform(scale, 0, 0, scale, 0, 0);
      ctx!.clearRect(0, 0, 120, 120);
      ctx!.save();
      ctx!.translate(HG_CX, HG_CX);
      ctx!.rotate(rotation);
      ctx!.translate(-HG_CX, -HG_CX);

      drawGlassFill();
      drawTopSand(now / 1000);
      drawBottomSand();
      drawStream(now / 1000);
      drawGlassFront();
      drawCaps();

      ctx!.restore();
    }

    function startFlip(direction: 1 | -1 = 1, now = performance.now()): void {
      if (motion.flip) return;
      motion.tilt = 0;
      if (reduced) {
        swapBulbs();
        motion.rotation = 0;
        renderFrame(now, 0);
        return;
      }
      motion.flip = { startRotation: motion.rotation, direction, startedAt: now, duration: HG_FLIP_MS, swapped: false };
    }

    function frame(now: number): void {
      if (disposed) return;
      raf = window.requestAnimationFrame(frame);
      if (!onScreen || document.hidden) {
        last = now;
        return;
      }
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
      last = now;

      if (motion.flip) {
        const f = motion.flip;
        const p = Math.max(0, Math.min(1, (now - f.startedAt) / f.duration));
        const eased = p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2;
        motion.rotation = f.startRotation + f.direction * Math.PI * eased;
        if (p >= 0.5 && !f.swapped) {
          swapBulbs();
          f.swapped = true;
        }
        if (p >= 1) {
          motion.rotation = 0;
          motion.tilt = 0;
          motion.flip = null;
        }
      } else {
        motion.rotation += (motion.tilt - motion.rotation) * Math.min(1, dt * 12);
        if (sim.r > 0) {
          const drain = Math.min(sim.r, dt / HG_DRAIN_SECONDS);
          sim.r -= drain;
          const mid = (HG_COLS - 1) / 2;
          sim.h[mid] += (drain * sim.volume) / HG_DX;
          relaxHg(sim, 6);
          sim.hold = 0;
        } else {
          relaxHg(sim, 2);
          sim.hold += dt;
          if (sim.hold >= HG_EMPTY_HOLD_SECONDS) startFlip(1, now);
        }
      }

      renderFrame(now, motion.rotation);
    }

    // --- Interaction: click/tap flips, sideways drag tilts then flips ---
    let dragStartX: number | null = null;
    let suppressClick = false;

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      dragStartX = event.clientX;
      suppressClick = false;
      try {
        button.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort.
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (dragStartX === null) return;
      const dx = event.clientX - dragStartX;
      if (Math.abs(dx) > 5) suppressClick = true;
      if (!motion.flip && !reduced) {
        const maxTilt = (30 * Math.PI) / 180;
        motion.tilt = Math.max(-maxTilt, Math.min(maxTilt, (dx / 90) * maxTilt));
      }
    };

    const onPointerUp = (event: PointerEvent) => {
      if (dragStartX === null) return;
      const dx = event.clientX - dragStartX;
      dragStartX = null;
      motion.tilt = 0;
      if (Math.abs(dx) >= 56) {
        suppressClick = true;
        startFlip(dx > 0 ? 1 : -1);
      }
      try {
        button.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    };

    const onPointerCancel = () => {
      dragStartX = null;
      motion.tilt = 0;
    };

    const onClick = () => {
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      startFlip(1);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        startFlip(-1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        startFlip(1);
      }
    };

    button.addEventListener("pointerdown", onPointerDown);
    button.addEventListener("pointermove", onPointerMove);
    button.addEventListener("pointerup", onPointerUp);
    button.addEventListener("pointercancel", onPointerCancel);
    button.addEventListener("click", onClick);
    button.addEventListener("keydown", onKeyDown);

    if (reduced) {
      renderFrame(performance.now(), 0);
    } else {
      raf = window.requestAnimationFrame(frame);
    }

    return () => {
      disposed = true;
      observer?.disconnect();
      window.cancelAnimationFrame(raf);
      button.removeEventListener("pointerdown", onPointerDown);
      button.removeEventListener("pointermove", onPointerMove);
      button.removeEventListener("pointerup", onPointerUp);
      button.removeEventListener("pointercancel", onPointerCancel);
      button.removeEventListener("click", onClick);
      button.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  return (
    <button
      ref={buttonRef}
      type="button"
      className="lp-hourglass"
      aria-label="Hourglass. Click, drag sideways, or press Enter to flip it."
      title="Click or drag sideways to flip the hourglass"
    >
      <canvas ref={canvasRef} className="lp-hourglass-canvas" aria-hidden="true" />
      <span className="lp-hourglass-hint" aria-hidden="true">
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M13 8a5 5 0 1 1-1.46-3.54" />
          <path d="M13 3.2v2.6h-2.6" />
        </svg>
        Flip
      </span>
    </button>
  );
}

function TimeSavedScene() {
  const [roles, setRoles] = useState(5);
  const [applicants, setApplicants] = useState(60);
  const screened = roles * applicants;
  // Planning illustration only: 20 minutes of manual first-pass review per candidate.
  const rawHours = (screened * 20) / 60;
  const hours = Math.round(rawHours);

  return (
    <div className="lp-time-scene">
      <div className="lp-calc-panel">
        <p className="lp-eyebrow">Screening time</p>

        <div className="lp-calc-grid">
          <div className="lp-calc-fields">
            <RangeField label="Open roles per month" value={roles} min={1} max={50} onChange={setRoles} />
            <RangeField label="Candidates per role" value={applicants} min={10} max={500} onChange={setApplicants} />
          </div>

          <div className="lp-calc-out">
            <Hourglass />
            <div className="lp-calc-out-copy">
              <div className="lp-calc-out-stat">
                <output className="lp-calc-stat" aria-live="polite">{hours.toLocaleString()}</output>
                <span className="lp-calc-hrs">hrs saved</span>
              </div>
              <p className="lp-calc-desc">on manual first-pass screening, per month.</p>
              <p className="lp-calc-scope">
                <span className="lp-calc-scope-num">{screened.toLocaleString()}</span> candidates in scope
              </p>
            </div>
          </div>
        </div>

        <div className="lp-calc-foot">
          <p className="lp-calc-footnote">
            Assumes 20 minutes per candidate for manual CV review or an early screening call. Excludes time spent inside
            Xeera, and actual time will vary.
          </p>
          <span className="lp-calc-chip">Illustrative</span>
        </div>
      </div>
    </div>
  );
}
