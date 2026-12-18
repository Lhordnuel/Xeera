import { memo, useId } from "react";

export type XeeraMood = "idle" | "thinking" | "happy" | "listening";

/**
 * Xeera's character: a small cat-eared robot with a glossy dark visor, glowing
 * eyes and a navy hoodie with an X on the chest — tuned to Vaultio's calmer
 * blue with soft 3D-style shading.
 *
 * - `XeeraFace` is the head-only mark used for avatars and chat bubbles.
 * - `XeeraCharacter` is the full waving character used on the landing page.
 */
function useSvgIds() {
  const raw = useId().replace(/[^a-zA-Z0-9]/g, "");
  return {
    head: `xc-head-${raw}`,
    headShade: `xc-hshade-${raw}`,
    ear: `xc-ear-${raw}`,
    earInner: `xc-ear-in-${raw}`,
    visor: `xc-visor-${raw}`,
    visorGlow: `xc-vglow-${raw}`,
    eye: `xc-eye-${raw}`,
    body: `xc-body-${raw}`,
    bodyShade: `xc-bshade-${raw}`,
    hoodie: `xc-hoodie-${raw}`,
    hoodieHi: `xc-hhood-${raw}`,
    glow: `xc-glow-${raw}`,
    halo: `xc-halo-${raw}`,
  };
}

function Defs({ ids }: { ids: ReturnType<typeof useSvgIds> }) {
  return (
    <defs>
      <radialGradient id={ids.head} cx="30%" cy="20%" r="88%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="42%" stopColor="#f5f8ff" />
        <stop offset="76%" stopColor="#e0e8fa" />
        <stop offset="100%" stopColor="#c3d3f2" />
      </radialGradient>
      <linearGradient id={ids.headShade} x1="50%" y1="55%" x2="50%" y2="100%">
        <stop offset="0%" stopColor="#9fb9ea" stopOpacity="0" />
        <stop offset="100%" stopColor="#8ea9e2" stopOpacity="0.55" />
      </linearGradient>
      <linearGradient id={ids.ear} x1="18%" y1="0%" x2="82%" y2="100%">
        <stop offset="0%" stopColor="#5a92ff" />
        <stop offset="45%" stopColor="#2f6cf2" />
        <stop offset="100%" stopColor="#1a43a6" />
      </linearGradient>
      <radialGradient id={ids.earInner} cx="38%" cy="28%" r="85%">
        <stop offset="0%" stopColor="#f0f8ff" />
        <stop offset="45%" stopColor="#b6d7ff" />
        <stop offset="100%" stopColor="#5f97f0" />
      </radialGradient>
      <linearGradient id={ids.visor} x1="22%" y1="0%" x2="80%" y2="100%">
        <stop offset="0%" stopColor="#1d2e4e" />
        <stop offset="45%" stopColor="#0b1528" />
        <stop offset="100%" stopColor="#03070f" />
      </linearGradient>
      <radialGradient id={ids.visorGlow} cx="50%" cy="56%" r="55%">
        <stop offset="0%" stopColor="#7fb0ff" stopOpacity="0.36" />
        <stop offset="100%" stopColor="#7fb0ff" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={ids.eye} cx="42%" cy="34%" r="72%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="38%" stopColor="#e2f1ff" />
        <stop offset="78%" stopColor="#9fc9ff" />
        <stop offset="100%" stopColor="#74abff" />
      </radialGradient>
      <linearGradient id={ids.body} x1="18%" y1="0%" x2="84%" y2="100%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="52%" stopColor="#eef2fd" />
        <stop offset="100%" stopColor="#c5d3f0" />
      </linearGradient>
      <linearGradient id={ids.bodyShade} x1="50%" y1="0%" x2="50%" y2="100%">
        <stop offset="0%" stopColor="#9fb6e4" stopOpacity="0.35" />
        <stop offset="100%" stopColor="#9fb6e4" stopOpacity="0" />
      </linearGradient>
      <linearGradient id={ids.hoodie} x1="18%" y1="0%" x2="84%" y2="100%">
        <stop offset="0%" stopColor="#30456f" />
        <stop offset="42%" stopColor="#1b2d55" />
        <stop offset="100%" stopColor="#0b1730" />
      </linearGradient>
      <linearGradient id={ids.hoodieHi} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="#7fa4ff" stopOpacity="0.5" />
        <stop offset="100%" stopColor="#7fa4ff" stopOpacity="0" />
      </linearGradient>
      <radialGradient id={ids.halo} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#2f6cf2" stopOpacity="0.22" />
        <stop offset="65%" stopColor="#2f6cf2" stopOpacity="0.06" />
        <stop offset="100%" stopColor="#2f6cf2" stopOpacity="0" />
      </radialGradient>
      <filter id={ids.glow} x="-80%" y="-80%" width="260%" height="260%">
        <feGaussianBlur stdDeviation="3.4" result="blur" />
        <feMerge>
          <feMergeNode in="blur" />
          <feMergeNode in="blur" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
    </defs>
  );
}

function Sparkle({ x, y, scale = 1, className = "xc-spark" }: { x: number; y: number; scale?: number; className?: string }) {
  return (
    <g className={className} transform={`translate(${x} ${y}) scale(${scale})`}>
      <path d="M0 -10 L2.7 -4.4 L8.4 -3.1 L4.3 1 L5.3 6.8 L0 3.9 L-5.3 6.8 L-4.3 1 L-8.4 -3.1 L-2.7 -4.4 Z" fill="#9cc8ff" />
    </g>
  );
}

function Eyes({
  ids,
  leftX,
  rightX,
  cy,
  rx,
  ry,
  arcSpan,
  animated = true,
}: {
  ids: ReturnType<typeof useSvgIds>;
  leftX: number;
  rightX: number;
  cy: number;
  rx: number;
  ry: number;
  arcSpan: number;
  animated?: boolean;
}) {
  const half = arcSpan / 2;
  const peak = cy - ry * 1.95;
  const baseY = cy + ry * 0.42;
  const arc = (cx: number) => `M${cx - half} ${baseY} Q${cx} ${peak} ${cx + half} ${baseY}`;
  // The glow filter (feGaussianBlur) is the most expensive part of the face;
  // static instances (chat message avatars) skip it entirely.
  const glow = animated ? `url(#${ids.glow})` : undefined;
  return (
    <>
      <g className="xc-eyes xc-eyes-happy" filter={glow}>
        <path d={arc(leftX)} fill="none" stroke={`url(#${ids.eye})`} strokeWidth={ry * 0.58} strokeLinecap="round" transform={`rotate(-6 ${leftX} ${cy})`} />
        <path d={arc(rightX)} fill="none" stroke={`url(#${ids.eye})`} strokeWidth={ry * 0.58} strokeLinecap="round" transform={`rotate(6 ${rightX} ${cy})`} />
      </g>
      <g className="xc-eyes-open" filter={glow}>
        <g className="xc-eye-open xc-eye-open-l">
          <ellipse cx={leftX} cy={cy} rx={rx} ry={ry} fill={`url(#${ids.eye})`} />
          <ellipse cx={leftX} cy={cy + ry * 0.08} rx={rx * 0.52} ry={ry * 0.6} fill="#ffffff" opacity="0.78" />
          <circle cx={leftX - rx * 0.3} cy={cy - ry * 0.38} r={rx * 0.22} fill="#ffffff" opacity="0.95" />
        </g>
        <g className="xc-eye-open xc-eye-open-r">
          <ellipse cx={rightX} cy={cy} rx={rx} ry={ry} fill={`url(#${ids.eye})`} />
          <ellipse cx={rightX} cy={cy + ry * 0.08} rx={rx * 0.52} ry={ry * 0.6} fill="#ffffff" opacity="0.78" />
          <circle cx={rightX - rx * 0.3} cy={cy - ry * 0.38} r={rx * 0.22} fill="#ffffff" opacity="0.95" />
        </g>
      </g>
    </>
  );
}

/** Head-only Xeera — avatars, chat bubbles, small marks. */
function XeeraFaceInner({
  size = 40,
  mood = "idle",
  className = "",
  title,
  animated = true,
}: {
  size?: number;
  mood?: XeeraMood;
  className?: string;
  title?: string;
  /** Static instances skip the glow filter and all CSS animations (cheap to paint). */
  animated?: boolean;
}) {
  const ids = useSvgIds();
  return (
    <span
      className={`xf xc-${mood}${animated ? "" : " xc-static"}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <svg className="xf-svg" viewBox="0 0 160 150" width={size} height={size} focusable="false">
        <Defs ids={ids} />
        <circle cx="80" cy="84" r="72" fill={`url(#${ids.halo})`} />
        <g className="xc-float xc-float-face">
          {/* Ears */}
          <path d="M50 70 C38 56 28 38 25 17 C45 14 67 24 82 42 Z" fill={`url(#${ids.ear})`} stroke="#2458cc" strokeWidth="2.6" strokeLinejoin="round" />
          <path d="M110 70 C122 56 132 38 135 17 C115 14 93 24 78 42 Z" fill={`url(#${ids.ear})`} stroke="#1f4cba" strokeWidth="2.6" strokeLinejoin="round" />
          <path d="M47 58 C39 47 33 36 31 26 C44 26 58 32 69 43" fill="none" stroke="#8fb9ff" strokeOpacity="0.5" strokeWidth="2" strokeLinecap="round" />
          <path className="xc-ear-inner" d="M50 62 C42 51 35 39 32 28 C46 27 62 34 73 46 Z" fill={`url(#${ids.earInner})`} />
          <path className="xc-ear-inner" d="M110 62 C118 51 125 39 128 28 C114 27 98 34 87 46 Z" fill={`url(#${ids.earInner})`} />

          {/* Helmet */}
          <rect x="24" y="36" width="112" height="96" rx="46" fill={`url(#${ids.head})`} stroke="#cfdbf3" strokeWidth="1.4" />
          <rect x="24" y="36" width="112" height="96" rx="46" fill={`url(#${ids.headShade})`} opacity="0.5" />
          <path d="M38 58 C44 48 58 43 74 42" fill="none" stroke="#ffffff" strokeOpacity="0.95" strokeWidth="4.5" strokeLinecap="round" />
          <path d="M128 66 C133 84 129 106 118 120" fill="none" stroke="#9cc0ff" strokeOpacity="0.45" strokeWidth="3.2" strokeLinecap="round" />

          {/* Visor */}
          <rect x="40" y="55" width="80" height="64" rx="32" fill={`url(#${ids.visor})`} />
          <ellipse cx="80" cy="90" rx="34" ry="20" fill={`url(#${ids.visorGlow})`} />
          <path d="M52 71 C61 63 79 60 96 62" fill="none" stroke="#ffffff" strokeOpacity="0.15" strokeWidth="3.6" strokeLinecap="round" />
          <path d="M48 82 C49 78 52 75 56 73" fill="none" stroke="#ffffff" strokeOpacity="0.08" strokeWidth="3" strokeLinecap="round" />

          <Eyes ids={ids} leftX={61} rightX={99} cy={90} rx={9} ry={12} arcSpan={21} animated={animated} />

          {/* Thinking dots */}
          <g className="xc-think-dots" fill="#7fb0ff">
            <circle cx="124" cy="34" r="3.2" />
            <circle cx="135" cy="26" r="3.2" />
            <circle cx="146" cy="18" r="3.2" />
          </g>
        </g>
        <Sparkle x={141} y={44} scale={0.82} />
      </svg>
    </span>
  );
}

export const XeeraFace = memo(XeeraFaceInner);

/** Full-body Xeera — the landing-page character, waving. */
function XeeraCharacterInner({
  size = 200,
  mood = "happy",
  className = "",
  title,
  wave = true,
}: {
  size?: number;
  mood?: XeeraMood;
  className?: string;
  title?: string;
  wave?: boolean;
}) {
  const ids = useSvgIds();
  const width = Math.round(size * (220 / 250));
  return (
    <span
      className={`xf xc-${mood}${wave ? "" : " xc-no-wave"}${className ? ` ${className}` : ""}`}
      style={{ width, height: size }}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <svg className="xf-svg" viewBox="0 0 220 250" width={width} height={size} focusable="false">
        <Defs ids={ids} />
        <ellipse cx="110" cy="241" rx="52" ry="6.5" fill="#0d1b2e" opacity="0.12" />
        <circle cx="110" cy="140" r="108" fill={`url(#${ids.halo})`} />

        <g className="xc-float">
          {/* Ears */}
          <path d="M72 76 C56 60 42 38 38 14 C62 10 92 22 110 46 Z" fill={`url(#${ids.ear})`} stroke="#2458cc" strokeWidth="3.2" strokeLinejoin="round" />
          <path d="M148 76 C164 60 178 38 182 14 C158 10 128 22 110 46 Z" fill={`url(#${ids.ear})`} stroke="#1f4cba" strokeWidth="3.2" strokeLinejoin="round" />
          <path d="M68 64 C58 51 49 37 45 24 C62 24 80 32 95 46" fill="none" stroke="#8fb9ff" strokeOpacity="0.5" strokeWidth="2.6" strokeLinecap="round" />
          <path className="xc-ear-inner" d="M71 66 C60 53 50 38 46 25 C64 24 84 33 98 48 Z" fill={`url(#${ids.earInner})`} />
          <path className="xc-ear-inner" d="M149 66 C160 53 170 38 174 25 C156 24 136 33 122 48 Z" fill={`url(#${ids.earInner})`} />

          {/* Helmet */}
          <rect x="40" y="36" width="140" height="114" rx="56" fill={`url(#${ids.head})`} stroke="#cfdbf3" strokeWidth="1.6" />
          <rect x="40" y="36" width="140" height="114" rx="56" fill={`url(#${ids.headShade})`} opacity="0.5" />
          <path d="M56 64 C64 50 82 44 104 42" fill="none" stroke="#ffffff" strokeOpacity="0.95" strokeWidth="5.2" strokeLinecap="round" />
          <path d="M174 74 C180 96 174 122 160 138" fill="none" stroke="#9cc0ff" strokeOpacity="0.45" strokeWidth="3.8" strokeLinecap="round" />

          {/* Visor */}
          <rect x="60" y="55" width="100" height="76" rx="38" fill={`url(#${ids.visor})`} />
          <ellipse cx="110" cy="94" rx="42" ry="23" fill={`url(#${ids.visorGlow})`} />
          <path d="M76 72 C88 62 112 59 132 62" fill="none" stroke="#ffffff" strokeOpacity="0.15" strokeWidth="4.2" strokeLinecap="round" />
          <path d="M70 86 C71 80 75 76 81 73" fill="none" stroke="#ffffff" strokeOpacity="0.08" strokeWidth="3.4" strokeLinecap="round" />

          <Eyes ids={ids} leftX={88} rightX={132} cy={94} rx={10.5} ry={14} arcSpan={24} />

          {/* Thinking dots */}
          <g className="xc-think-dots" fill="#7fb0ff">
            <circle cx="172" cy="30" r="3.6" />
            <circle cx="184" cy="21" r="3.6" />
            <circle cx="196" cy="12" r="3.6" />
          </g>

          {/* Legs */}
          <rect x="88" y="208" width="20" height="30" rx="10" fill={`url(#${ids.body})`} />
          <rect x="112" y="208" width="20" height="30" rx="10" fill={`url(#${ids.body})`} />
          <rect x="88" y="208" width="20" height="14" rx="7" fill="#8ea9dc" opacity="0.35" />
          <rect x="112" y="208" width="20" height="14" rx="7" fill="#8ea9dc" opacity="0.35" />

          {/* Boots */}
          <g>
            <path d="M70 228 C70 222 74 219 80 219 L104 219 C111 219 115 223 115 229 L115 236 C115 241 111 244 104 244 L80 244 C74 244 70 240 70 235 Z" fill={`url(#${ids.body})`} stroke="#cfdbf3" strokeWidth="1.2" />
            <rect x="70" y="237" width="45" height="8" rx="4" fill="#2f6cf2" />
            <rect x="70" y="241.5" width="45" height="3.5" rx="1.75" fill="#1b44a8" opacity="0.7" />
            <path d="M82 225 C89 232 100 232 107 225" fill="none" stroke="#1b2c52" strokeWidth="2.4" strokeLinecap="round" opacity="0.6" />
            <path d="M78 222 C84 221 94 221 100 222" fill="none" stroke="#ffffff" strokeOpacity="0.8" strokeWidth="2.2" strokeLinecap="round" />
            <path d="M105 228 C105 222 109 219 115 219 L139 219 C146 219 150 223 150 229 L150 236 C150 241 146 244 139 244 L115 244 C109 244 105 240 105 235 Z" fill={`url(#${ids.body})`} stroke="#cfdbf3" strokeWidth="1.2" />
            <rect x="105" y="237" width="45" height="8" rx="4" fill="#2f6cf2" />
            <rect x="105" y="241.5" width="45" height="3.5" rx="1.75" fill="#1b44a8" opacity="0.7" />
            <path d="M117 225 C124 232 135 232 142 225" fill="none" stroke="#1b2c52" strokeWidth="2.4" strokeLinecap="round" opacity="0.6" />
            <path d="M113 222 C119 221 129 221 135 222" fill="none" stroke="#ffffff" strokeOpacity="0.8" strokeWidth="2.2" strokeLinecap="round" />
          </g>

          {/* Hoodie collar */}
          <path d="M62 144 C76 129 144 129 158 144 C170 156 166 174 153 178 L67 178 C54 174 50 156 62 144 Z" fill="#13203c" />
          <path d="M74 150 C88 141 132 141 146 150" fill="none" stroke="#2c416f" strokeWidth="2.6" strokeLinecap="round" opacity="0.7" />

          {/* Left sleeve (resting) */}
          <path d="M80 157 C62 161 50 182 52 202 C56 212 72 212 78 202 C82 188 88 173 92 164 Z" fill="#172a4f" />
          <path d="M62 186 C66 194 72 198 78 198" fill="none" stroke="#33497a" strokeWidth="2.4" strokeLinecap="round" opacity="0.7" />

          {/* Hoodie body */}
          <path d="M80 155 C90 148 130 148 140 155 C152 173 156 200 150 217 C134 225 86 225 70 217 C64 200 68 173 80 155 Z" fill={`url(#${ids.hoodie})`} />
          <path d="M82 157 C90 151 104 149 112 149 L100 222 C86 222 76 220 70 217 C64 200 68 173 82 157 Z" fill={`url(#${ids.hoodieHi})`} opacity="0.5" />
          <path d="M110 156 C106 178 106 200 108 222" fill="none" stroke="#081124" strokeWidth="2.6" opacity="0.6" />
          <path d="M95 162 C90 180 90 202 95 221" fill="none" stroke="#31466f" strokeWidth="2.2" opacity="0.55" />
          <path d="M74 208 C90 217 130 217 146 208" fill="none" stroke="#081124" strokeWidth="2.2" opacity="0.45" />

          {/* X emblem */}
          <g transform="translate(126 167)">
            <g stroke="#2f6cf2" strokeWidth="7.4" strokeLinecap="round" opacity="0.45">
              <path d="M0 0 L16 16" />
              <path d="M16 0 L0 16" />
            </g>
            <g stroke="#a9d1ff" strokeWidth="4.8" strokeLinecap="round">
              <path d="M0 0 L16 16" />
              <path d="M16 0 L0 16" />
            </g>
          </g>

          {/* Waving arm */}
          <g className="xc-arm">
            <path d="M139 155 C155 148 172 149 184 156 C191 161 190 174 181 178 C168 182 154 180 144 175 Z" fill="#172a4f" />
            <path d="M166 152 C172 158 175 168 173 178" fill="none" stroke="#33497a" strokeWidth="2.4" strokeLinecap="round" opacity="0.7" />
            <ellipse cx="181" cy="168" rx="5.6" ry="11.4" fill="#0f1b33" transform="rotate(16 181 168)" />
            <circle cx="179" cy="149" r="7" fill={`url(#${ids.body})`} stroke="#c3d2f0" strokeWidth="1.2" />
            <circle cx="188" cy="164" r="14.2" fill={`url(#${ids.body})`} stroke="#c3d2f0" strokeWidth="1.3" />
            <path d="M180 160 C184 162.6 189 162.6 194 160" fill="none" stroke="#b3c5e8" strokeWidth="1.9" strokeLinecap="round" />
            <path d="M183 170 C187 172 191 171.5 194 169" fill="none" stroke="#b3c5e8" strokeWidth="1.7" strokeLinecap="round" opacity="0.8" />
          </g>
        </g>

        <Sparkle x={28} y={36} scale={1} />
        <Sparkle x={196} y={44} scale={0.72} className="xc-spark xc-spark-2" />
      </svg>
    </span>
  );
}

export const XeeraCharacter = memo(XeeraCharacterInner);
