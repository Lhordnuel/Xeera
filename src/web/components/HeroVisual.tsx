import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { XeeraFace } from "./XeeraFace";

export type HeroAudience = "talent" | "hiring";

/** Animated hero visual that adapts to the chosen audience. */
export function HeroVisual({ audience }: { audience: HeroAudience }) {
  return audience === "talent" ? <GlobeScene /> : <TimeSavedScene />;
}

// ---------------------------------------------------------------------------
// Talent — interactive globe (drag sideways to spin; vertical gestures scroll)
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
  { city: "London", title: "Account Executive", place: "London · hybrid", tag: "Vaultio", tone: "vaultio", dy: 0 },
  { city: "Berlin", title: "Backend Engineer", place: "Berlin · remote", tag: "Vaultio", tone: "vaultio", dy: 0 },
  { city: "São Paulo", title: "Data Analyst", place: "São Paulo · remote", tag: "Web lead", tone: "web", dy: 0 },
  { city: "New York", title: "Senior Product Designer", place: "Remote · worldwide", tag: "Vaultio", tone: "vaultio", dy: 30 },
  { city: "Singapore", title: "Product Manager", place: "Singapore · hybrid", tag: "Vaultio", tone: "vaultio", dy: -18 },
];

function cityVector(city: City): [number, number, number] {
  const lat = city.lat * DEG;
  const lon = city.lon * DEG;
  return [Math.cos(lat) * Math.sin(lon), Math.sin(lat), Math.cos(lat) * Math.cos(lon)];
}

function projectVec(x: number, y: number, z: number, rotDeg: number, radiusMul = 1) {
  const r = rotDeg * DEG;
  const xr = x * Math.cos(r) + z * Math.sin(r);
  const zr = -x * Math.sin(r) + z * Math.cos(r);
  const yT = y * Math.cos(TILT) - zr * Math.sin(TILT);
  const zT = y * Math.sin(TILT) + zr * Math.cos(TILT);
  return { x: CX + xr * R * radiusMul, y: CY - yT * R * radiusMul, z: zT };
}

function projectCity(city: City, rotDeg: number) {
  const [x, y, z] = cityVector(city);
  return projectVec(x, y, z, rotDeg);
}

function buildGrid(rotDeg: number): string[] {
  const paths: string[] = [];
  for (let lon = -180; lon < 180; lon += 30) {
    let d = "";
    let pen = false;
    for (let lat = -84; lat <= 84; lat += 7) {
      const p = projectVec(
        Math.cos(lat * DEG) * Math.sin(lon * DEG),
        Math.sin(lat * DEG),
        Math.cos(lat * DEG) * Math.cos(lon * DEG),
        rotDeg,
      );
      if (p.z > 0.03) {
        d += `${pen ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
        pen = true;
      } else {
        pen = false;
      }
    }
    if (d) paths.push(d);
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    let d = "";
    let pen = false;
    for (let lon = -180; lon <= 180; lon += 7) {
      const p = projectVec(
        Math.cos(lat * DEG) * Math.sin(lon * DEG),
        Math.sin(lat * DEG),
        Math.cos(lat * DEG) * Math.cos(lon * DEG),
        rotDeg,
      );
      if (p.z > 0.03) {
        d += `${pen ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
        pen = true;
      } else {
        pen = false;
      }
    }
    if (d) paths.push(d);
  }
  return paths;
}

function buildArcs(rotDeg: number, byName: Map<string, City>): string[] {
  const paths: string[] = [];
  for (const [fromName, toName] of ARC_PAIRS) {
    const from = byName.get(fromName);
    const to = byName.get(toName);
    if (!from || !to) continue;
    const a = cityVector(from);
    const b = cityVector(to);
    const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
    const omega = Math.acos(dot);
    let d = "";
    let pen = false;
    const steps = 40;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const s1 = omega === 0 ? 1 - t : Math.sin((1 - t) * omega) / Math.sin(omega);
      const s2 = omega === 0 ? t : Math.sin(t * omega) / Math.sin(omega);
      const lift = 1 + 0.16 * Math.sin(Math.PI * t);
      const x = (s1 * a[0] + s2 * b[0]) * lift;
      const y = (s1 * a[1] + s2 * b[1]) * lift;
      const z = (s1 * a[2] + s2 * b[2]) * lift;
      const p = projectVec(x, y, z, rotDeg);
      if (p.z > 0.02) {
        d += `${pen ? "L" : "M"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`;
        pen = true;
      } else {
        pen = false;
      }
    }
    if (d) paths.push(d);
  }
  return paths;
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

  useEffect(() => {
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

  const byName = useMemo(() => new Map(CITIES.map((city) => [city.name, city])), []);
  const grid = useMemo(() => buildGrid(rot), [rot]);
  const arcs = useMemo(() => buildArcs(rot, byName), [rot, byName]);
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
        className={`lp-globe-wrap${dragging ? " lp-globe-dragging" : ""}`}
        role="img"
        aria-label="Interactive globe of cities where Xeera is searching for jobs. Drag sideways to spin it."
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={endDrag}
      >
        <div className="lp-globe-glow" aria-hidden="true" />
        <svg className="lp-globe-svg" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} aria-hidden="true">
          <defs>
            <radialGradient id="lp-globe-sphere" cx="34%" cy="26%" r="84%">
              <stop offset="0%" stopColor="#ffffff" />
              <stop offset="42%" stopColor="#edf4ff" />
              <stop offset="78%" stopColor="#d3e3fb" />
              <stop offset="100%" stopColor="#b6d0f5" />
            </radialGradient>
            <radialGradient id="lp-globe-sheen" cx="30%" cy="20%" r="60%">
              <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
              <stop offset="50%" stopColor="#ffffff" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
            </radialGradient>
            <linearGradient id="lp-globe-arc" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#2f6cf2" />
              <stop offset="100%" stopColor="#60a5fa" />
            </linearGradient>
            <radialGradient id="lp-globe-edge" cx="42%" cy="38%" r="62%">
              <stop offset="0%" stopColor="#2f6cf2" stopOpacity="0" />
              <stop offset="72%" stopColor="#2f6cf2" stopOpacity="0.04" />
              <stop offset="100%" stopColor="#1b4cc7" stopOpacity="0.2" />
            </radialGradient>
          </defs>

          <circle cx={CX} cy={CY} r={R} fill="url(#lp-globe-sphere)" stroke="#a9c4f2" strokeWidth="1.5" />

          <g className="lp-globe-grid">
            {grid.map((d, index) => (
              <path key={index} d={d} />
            ))}
          </g>

          <circle cx={CX} cy={CY} r={R} fill="url(#lp-globe-edge)" />
          <circle cx={CX} cy={CY} r={R} fill="url(#lp-globe-sheen)" />

          <g className="lp-globe-arcs">
            {arcs.map((d, index) => (
              <path key={index} d={d} className="lp-globe-arc" />
            ))}
          </g>

          <g className="lp-globe-dots">
            {views.filter((view) => view.p.z > 0.05).map((view) => (
              <g key={view.city.name} opacity={Math.min(1, 0.35 + view.p.z * 0.85)}>
                {view.city.major ? (
                  <circle className="lp-city-pulse" cx={view.p.x} cy={view.p.y} r={view.city.name === "London" ? 9 : 7} />
                ) : null}
                <circle className="lp-city-dot" cx={view.p.x} cy={view.p.y} r={view.city.major ? 3.8 : 2.6} />
              </g>
            ))}
          </g>
        </svg>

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
// Hiring — interactive "time saved" calculator (Vaultio-style panel)
// ---------------------------------------------------------------------------

function formatMinutes(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes));
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

function calcTimeSaved(applicants: number) {
  const lines = [
    {
      key: "screening",
      label: "Screening & evidence labels",
      before: applicants * 9,
      after: 4 + applicants * 0.05,
    },
    {
      key: "invites",
      label: "Approved assessment invites",
      before: applicants * 1.5,
      after: 1,
    },
    {
      key: "followups",
      label: "Follow-ups with pending candidates",
      before: applicants * 2,
      after: 1,
    },
  ];
  const beforeTotal = lines.reduce((sum, line) => sum + line.before, 0);
  const afterTotal = lines.reduce((sum, line) => sum + line.after, 0);
  const saved = Math.max(0, beforeTotal - afterTotal);
  return {
    lines,
    beforeTotal,
    afterTotal,
    saved,
    pct: beforeTotal > 0 ? Math.round((saved / beforeTotal) * 100) : 0,
  };
}

function TimeSavedScene() {
  const [applicants, setApplicants] = useState(40);
  const result = useMemo(() => calcTimeSaved(applicants), [applicants]);
  const progress = `${((applicants - 5) / (100 - 5)) * 100}%`;

  return (
    <div className="lp-time-scene">
      <div className="lp-scene-top">
        <span className="lp-live-pill"><i aria-hidden="true" /> Live estimate</span>
        <span className="lp-scene-caption">Xeera does the busywork while you make the call</span>
        <span className="lp-scene-legend">
          <span><i className="lp-legend-dot lp-legend-vaultio" aria-hidden="true" /> Human approval first</span>
        </span>
      </div>

      <div className="lp-calc-panel">
        <div className="lp-calc-head">
          <p className="lp-eyebrow">Time saved per role</p>
          <span className="lp-calc-chip">Illustrative</span>
        </div>

        <div className="lp-calc-slider">
          <div className="lp-calc-slider-top">
            <span>Applicants on the role</span>
            <b>{applicants}</b>
          </div>
          <input
            type="range"
            className="lp-range"
            min={5}
            max={100}
            step={5}
            value={applicants}
            aria-label="Applicants on the role"
            aria-valuetext={`${applicants} applicants`}
            style={{ "--lp-range-progress": progress } as CSSProperties}
            onChange={(event) => setApplicants(Number(event.target.value))}
          />
          <div className="lp-calc-scale"><span>5</span><span>100</span></div>
        </div>

        <div className="lp-calc-result" aria-live="polite">
          <output className="lp-calc-stat">{formatMinutes(result.saved)}</output>
          <span className="lp-delta">−{result.pct}% busywork</span>
          <span className="lp-calc-sub">
            saved on this role — {formatMinutes(result.beforeTotal)} of manual work becomes about {formatMinutes(result.afterTotal)} with Xeera.
          </span>
        </div>

        <div className="lp-calc-rows">
          {result.lines.map((line) => {
            const share = result.beforeTotal > 0 ? Math.round((line.before / result.beforeTotal) * 100) : 0;
            return (
              <div key={line.key} className="lp-calc-row">
                <div className="lp-calc-row-top">
                  <span>{line.label}</span>
                  <b>{formatMinutes(line.before)} <i aria-hidden="true">→</i> {formatMinutes(line.after)}</b>
                </div>
                <div className="lp-calc-meter">
                  <i style={{ width: `${Math.max(8, share)}%` }} />
                </div>
              </div>
            );
          })}
        </div>

        <div className="lp-calc-note">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="4" y="11" width="16" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
          </svg>
          <span>You approve every send. Xeera never auto-rejects, never invents evidence and never contacts anyone without your approval and candidate consent.</span>
        </div>
      </div>

      <div className="lp-scene-foot">
        <span className="lp-scene-pill"><i aria-hidden="true" /> Evidence-labelled reports</span>
        <span className="lp-scene-pill"><i aria-hidden="true" /> Emailed invites after your approval</span>
        <span className="lp-scene-pill"><i aria-hidden="true" /> Follow-ups tracked for you</span>
      </div>
    </div>
  );
}