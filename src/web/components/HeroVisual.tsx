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

function renderGlobe(canvas: HTMLCanvasElement, rotDeg: number, timeMs: number) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const scaleX = canvas.width / VIEW_W;
  const scaleY = canvas.height / VIEW_H;
  ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
  ctx.clearRect(0, 0, VIEW_W, VIEW_H);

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
  const halo = ctx.createRadialGradient(CX, CY, R * 0.6, CX, CY, R * 1.8);
  halo.addColorStop(0, "rgba(47,108,242,0.16)");
  halo.addColorStop(0.55, "rgba(47,108,242,0.06)");
  halo.addColorStop(1, "rgba(47,108,242,0)");
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(CX, CY, R * 1.8, 0, Math.PI * 2);
  ctx.fill();

  // Ocean sphere.
  const sphere = ctx.createRadialGradient(CX - R * 0.34, CY - R * 0.38, R * 0.1, CX, CY, R * 1.05);
  sphere.addColorStop(0, "#ffffff");
  sphere.addColorStop(0.42, "#eef4ff");
  sphere.addColorStop(0.78, "#d5e4fc");
  sphere.addColorStop(1, "#b4cff5");
  ctx.fillStyle = sphere;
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
  const landFill = ctx.createLinearGradient(CX - R, CY - R, CX + R, CY + R);
  landFill.addColorStop(0, "#5b93ff");
  landFill.addColorStop(0.55, "#3370f2");
  landFill.addColorStop(1, "#245ad2");
  ctx.fillStyle = landFill;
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
  const edge = ctx.createRadialGradient(CX, CY, R * 0.55, CX, CY, R);
  edge.addColorStop(0, "rgba(27,76,199,0)");
  edge.addColorStop(0.75, "rgba(27,76,199,0.06)");
  edge.addColorStop(1, "rgba(27,76,199,0.22)");
  ctx.fillStyle = edge;
  ctx.beginPath();
  ctx.arc(CX, CY, R, 0, Math.PI * 2);
  ctx.fill();

  const sheen = ctx.createRadialGradient(CX - R * 0.36, CY - R * 0.42, 0, CX - R * 0.36, CY - R * 0.42, R * 0.9);
  sheen.addColorStop(0, "rgba(255,255,255,0.5)");
  sheen.addColorStop(0.5, "rgba(255,255,255,0.08)");
  sheen.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = sheen;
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
    const loop = (now: number) => {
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
      renderGlobe(canvas, rotRef.current, reduce ? 0 : now);
      if (now - lastPaint > 32) {
        lastPaint = now;
        setRot(rotRef.current);
      }
      raf = requestAnimationFrame(loop);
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

function Hourglass() {
  return (
    <svg className="lp-hourglass" viewBox="0 0 120 120" aria-hidden="true">
      <defs>
        <clipPath id="lp-hg-top-clip">
          <path d="M33 17 H87 C87 35 72 47 63 57 H57 C48 47 33 35 33 17 Z" />
        </clipPath>
        <clipPath id="lp-hg-bottom-clip">
          <path d="M57 63 C48 73 33 85 33 103 H87 C87 85 72 73 63 63 Z" />
        </clipPath>
        <linearGradient id="lp-hg-sand" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#f8cc7a" />
          <stop offset="100%" stopColor="#df9a34" />
        </linearGradient>
      </defs>

      {/* Frame caps */}
      <rect x="20" y="8" width="80" height="9" rx="4.5" fill="var(--lp-ink)" />
      <rect x="20" y="103" width="80" height="9" rx="4.5" fill="var(--lp-ink)" />

      {/* Glass */}
      <path
        d="M33 17 H87 C87 35 72 47 63 57 V63 C72 73 87 85 87 103 H33 C33 85 48 73 57 63 V57 C48 47 33 35 33 17 Z"
        fill="#eff4fd"
        stroke="#b3c5e2"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />

      {/* Top sand (slowly slips away) */}
      <g clipPath="url(#lp-hg-top-clip)">
        <g className="lp-hg-sand-top">
          <rect x="26" y="12" width="68" height="50" fill="url(#lp-hg-sand)" />
          <path d="M26 12 H94 V19 Q60 24 26 19 Z" fill="#fbe0a8" opacity="0.75" />
        </g>
      </g>

      {/* Falling stream */}
      <g className="lp-hg-stream">
        <line x1="60" y1="57" x2="60" y2="90" stroke="#e2a13c" strokeWidth="1.8" strokeLinecap="round" strokeDasharray="2 3" />
      </g>

      {/* Bottom sand (piles up) */}
      <g clipPath="url(#lp-hg-bottom-clip)">
        <g className="lp-hg-sand-bottom">
          <rect x="26" y="60" width="68" height="46" fill="url(#lp-hg-sand)" />
          <path d="M26 104 H94 V99 Q60 95 26 99 Z" fill="#c9862a" opacity="0.35" />
        </g>
      </g>

      {/* Glass highlights */}
      <path d="M41 24 C41 33 46 41 52 48" fill="none" stroke="#ffffff" strokeOpacity="0.9" strokeWidth="2.4" strokeLinecap="round" />
      <path d="M79 96 C79 88 74 81 68 75" fill="none" stroke="#ffffff" strokeOpacity="0.55" strokeWidth="2" strokeLinecap="round" />
    </svg>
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
