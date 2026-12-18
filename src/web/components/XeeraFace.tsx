import { useId } from "react";

export type XeeraMood = "idle" | "thinking" | "happy" | "listening";

/**
 * Xeera's character: a small cat-eared robot with a dark visor, glowing eyes
 * and a navy hoodie with an X on the chest — tuned to Vaultio's calmer blue.
 *
 * - `XeeraFace` is the head-only mark used for avatars and chat bubbles.
 * - `XeeraCharacter` is the full waving character used on the landing page.
 */
function useSvgIds() {
  const raw = useId().replace(/[^a-zA-Z0-9]/g, "");
  return {
    head: `xc-head-${raw}`,
    ear: `xc-ear-${raw}`,
    earInner: `xc-ear-in-${raw}`,
    visor: `xc-visor-${raw}`,
    visorGlow: `xc-vglow-${raw}`,
    eye: `xc-eye-${raw}`,
    body: `xc-body-${raw}`,
    hoodie: `xc-hoodie-${raw}`,
    glow: `xc-glow-${raw}`,
    halo: `xc-halo-${raw}`,
  };
}

function Defs({ ids }: { ids: ReturnType<typeof useSvgIds> }) {
  return (
    <defs>
      <linearGradient id={ids.head} x1="18%" y1="6%" x2="86%" y2="98%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="55%" stopColor="#eef2fd" />
        <stop offset="100%" stopColor="#d5dff6" />
      </linearGradient>
      <linearGradient id={ids.ear} x1="15%" y1="0%" x2="85%" y2="100%">
        <stop offset="0%" stopColor="#3a78f4" />
        <stop offset="55%" stopColor="#2f6cf2" />
        <stop offset="100%" stopColor="#1b44a8" />
      </linearGradient>
      <linearGradient id={ids.earInner} x1="20%" y1="0%" x2="80%" y2="100%">
        <stop offset="0%" stopColor="#c4deff" />
        <stop offset="55%" stopColor="#8fbdfb" />
        <stop offset="100%" stopColor="#5f97f0" />
      </linearGradient>
      <linearGradient id={ids.visor} x1="20%" y1="0%" x2="80%" y2="100%">
        <stop offset="0%" stopColor="#182742" />
        <stop offset="55%" stopColor="#0b1528" />
        <stop offset="100%" stopColor="#060c17" />
      </linearGradient>
      <radialGradient id={ids.visorGlow} cx="50%" cy="55%" r="55%">
        <stop offset="0%" stopColor="#7fb0ff" stopOpacity="0.32" />
        <stop offset="100%" stopColor="#7fb0ff" stopOpacity="0" />
      </radialGradient>
      <linearGradient id={ids.eye} x1="0%" y1="0%" x2="0%" y2="100%">
        <stop offset="0%" stopColor="#f2f9ff" />
        <stop offset="55%" stopColor="#b7d8ff" />
        <stop offset="100%" stopColor="#7fb0ff" />
      </linearGradient>
      <linearGradient id={ids.body} x1="15%" y1="0%" x2="85%" y2="100%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="60%" stopColor="#e9eefb" />
        <stop offset="100%" stopColor="#cbd7f1" />
      </linearGradient>
      <linearGradient id={ids.hoodie} x1="15%" y1="0%" x2="85%" y2="100%">
        <stop offset="0%" stopColor="#22345c" />
        <stop offset="50%" stopColor="#16264a" />
        <stop offset="100%" stopColor="#0e1a33" />
      </linearGradient>
      <radialGradient id={ids.halo} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#2f6cf2" stopOpacity="0.2" />
        <stop offset="70%" stopColor="#2f6cf2" stopOpacity="0.05" />
        <stop offset="100%" stopColor="#2f6cf2" stopOpacity="0" />
      </radialGradient>
      <filter id={ids.glow} x="-70%" y="-70%" width="240%" height="240%">
        <feGaussianBlur stdDeviation="3" result="blur" />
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
}: {
  ids: ReturnType<typeof useSvgIds>;
  leftX: number;
  rightX: number;
  cy: number;
  rx: number;
  ry: number;
  arcSpan: number;
}) {
  const half = arcSpan / 2;
  const peak = cy - ry * 1.9;
  const arc = (cx: number) => `M${cx - half} ${cy + ry * 0.45} Q${cx} ${peak} ${cx + half} ${cy + ry * 0.45}`;
  return (
    <>
      <g className="xc-eyes xc-eyes-happy" filter={`url(#${ids.glow})`}>
        <path d={arc(leftX)} fill="none" stroke={`url(#${ids.eye})`} strokeWidth={ry * 0.58} strokeLinecap="round" />
        <path d={arc(rightX)} fill="none" stroke={`url(#${ids.eye})`} strokeWidth={ry * 0.58} strokeLinecap="round" />
      </g>
      <g className="xc-eyes-open" filter={`url(#${ids.glow})`}>
        <g className="xc-eye-open xc-eye-open-l">
          <ellipse cx={leftX} cy={cy} rx={rx} ry={ry} fill={`url(#${ids.eye})`} />
          <circle cx={leftX - rx * 0.28} cy={cy - ry * 0.34} r={rx * 0.26} fill="#ffffff" opacity="0.92" />
        </g>
        <g className="xc-eye-open xc-eye-open-r">
          <ellipse cx={rightX} cy={cy} rx={rx} ry={ry} fill={`url(#${ids.eye})`} />
          <circle cx={rightX - rx * 0.28} cy={cy - ry * 0.34} r={rx * 0.26} fill="#ffffff" opacity="0.92" />
        </g>
      </g>
    </>
  );
}

/** Head-only Xeera — avatars, chat bubbles, small marks. */
export function XeeraFace({
  size = 40,
  mood = "idle",
  className = "",
  title,
}: {
  size?: number;
  mood?: XeeraMood;
  className?: string;
  title?: string;
}) {
  const ids = useSvgIds();
  return (
    <span
      className={`xf xc-${mood}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <svg className="xf-svg" viewBox="0 0 160 150" width={size} height={size} focusable="false">
        <Defs ids={ids} />
        <circle cx="80" cy="88" r="70" fill={`url(#${ids.halo})`} />
        <g className="xc-float xc-float-face">
          {/* Ears */}
          <path d="M48 74 C36 60 26 42 22 22 C40 20 63 28 79 45 Z" fill={`url(#${ids.ear})`} stroke="#2458cc" strokeWidth="3" strokeLinejoin="round" />
          <path d="M112 74 C124 60 134 42 138 22 C120 20 97 28 81 45 Z" fill={`url(#${ids.ear})`} stroke="#1f4cba" strokeWidth="3" strokeLinejoin="round" />
          <path className="xc-ear-inner" d="M47 65 C38 54 31 42 28 31 C41 31 56 37 67 48 Z" fill={`url(#${ids.earInner})`} />
          <path className="xc-ear-inner" d="M113 65 C122 54 129 42 132 31 C119 31 104 37 93 48 Z" fill={`url(#${ids.earInner})`} />

          {/* Helmet */}
          <rect x="22" y="42" width="116" height="94" rx="46" fill={`url(#${ids.head})`} stroke="#cfdbf3" strokeWidth="1.4" />
          <ellipse cx="60" cy="60" rx="24" ry="9" fill="#ffffff" opacity="0.85" transform="rotate(-14 60 60)" />
          <path d="M30 112 C44 134 116 134 130 112 C120 130 40 130 30 112 Z" fill="#bccdf0" opacity="0.45" />

          {/* Visor */}
          <rect x="37" y="59" width="86" height="61" rx="30.5" fill={`url(#${ids.visor})`} />
          <ellipse cx="80" cy="92" rx="34" ry="18" fill={`url(#${ids.visorGlow})`} />
          <path d="M49 71 C58 64 76 62 93 64" fill="none" stroke="#ffffff" strokeOpacity="0.18" strokeWidth="4" strokeLinecap="round" />

          <Eyes ids={ids} leftX={64} rightX={96} cy={90} rx={9.5} ry={12} arcSpan={25} />

          {/* Thinking dots */}
          <g className="xc-think-dots" fill="#7fb0ff">
            <circle cx="124" cy="36" r="3.2" />
            <circle cx="135" cy="28" r="3.2" />
            <circle cx="146" cy="20" r="3.2" />
          </g>
        </g>
        <Sparkle x={140} y={44} scale={0.85} />
      </svg>
    </span>
  );
}

/** Full-body Xeera — the landing-page character, waving. */
export function XeeraCharacter({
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
        <ellipse cx="110" cy="240" rx="54" ry="7" fill="#0d1b2e" opacity="0.1" />
        <circle cx="110" cy="140" r="108" fill={`url(#${ids.halo})`} />

        <g className="xc-float">
          {/* Ears */}
          <path d="M74 74 C60 58 48 38 44 16 C66 14 92 24 108 45 Z" fill={`url(#${ids.ear})`} stroke="#2458cc" strokeWidth="3.4" strokeLinejoin="round" />
          <path d="M146 74 C160 58 172 38 176 16 C154 14 128 24 112 45 Z" fill={`url(#${ids.ear})`} stroke="#1f4cba" strokeWidth="3.4" strokeLinejoin="round" />
          <path className="xc-ear-inner" d="M73 65 C63 53 54 39 51 27 C66 27 84 34 96 47 Z" fill={`url(#${ids.earInner})`} />
          <path className="xc-ear-inner" d="M147 65 C157 53 166 39 169 27 C154 27 136 34 124 47 Z" fill={`url(#${ids.earInner})`} />

          {/* Helmet */}
          <rect x="46" y="40" width="128" height="104" rx="51" fill={`url(#${ids.head})`} stroke="#cfdbf3" strokeWidth="1.6" />
          <ellipse cx="88" cy="60" rx="27" ry="10" fill="#ffffff" opacity="0.85" transform="rotate(-14 88 60)" />
          <path d="M56 118 C72 144 148 144 164 118 C150 138 70 138 56 118 Z" fill="#bccdf0" opacity="0.45" />

          {/* Visor */}
          <rect x="63" y="57" width="94" height="68" rx="34" fill={`url(#${ids.visor})`} />
          <ellipse cx="110" cy="94" rx="38" ry="20" fill={`url(#${ids.visorGlow})`} />
          <path d="M77 70 C87 62 107 60 126 62" fill="none" stroke="#ffffff" strokeOpacity="0.18" strokeWidth="4.4" strokeLinecap="round" />

          <Eyes ids={ids} leftX={92} rightX={128} cy={92} rx={10.5} ry={13.5} arcSpan={27} />

          {/* Thinking dots */}
          <g className="xc-think-dots" fill="#7fb0ff">
            <circle cx="172" cy="30" r="3.6" />
            <circle cx="184" cy="21" r="3.6" />
            <circle cx="196" cy="12" r="3.6" />
          </g>

          {/* Legs */}
          <rect x="86" y="206" width="20" height="28" rx="10" fill={`url(#${ids.body})`} />
          <rect x="114" y="206" width="20" height="28" rx="10" fill={`url(#${ids.body})`} />

          {/* Boots */}
          <g>
            <path d="M72 222 C72 217 76 214 81 214 L104 214 C110 214 114 218 114 224 L114 230 C114 235 110 238 104 238 L82 238 C76 238 72 234 72 229 Z" fill={`url(#${ids.body})`} stroke="#cfdbf3" strokeWidth="1.2" />
            <rect x="72" y="231" width="42" height="8" rx="4" fill="#2f6cf2" />
            <path d="M84 220 C90 226 100 226 106 220" fill="none" stroke="#1b2c52" strokeWidth="2.4" strokeLinecap="round" opacity="0.65" />
            <path d="M108 222 C108 217 112 214 117 214 L140 214 C146 214 150 218 150 224 L150 230 C150 235 146 238 140 238 L118 238 C112 238 108 234 108 229 Z" fill={`url(#${ids.body})`} stroke="#cfdbf3" strokeWidth="1.2" />
            <rect x="108" y="231" width="42" height="8" rx="4" fill="#2f6cf2" />
            <path d="M120 220 C126 226 136 226 142 220" fill="none" stroke="#1b2c52" strokeWidth="2.4" strokeLinecap="round" opacity="0.65" />
          </g>

          {/* Hoodie collar */}
          <path d="M64 142 C76 128 144 128 156 142 C168 154 164 172 152 176 L68 176 C56 172 52 154 64 142 Z" fill="#14223f" />

          {/* Left sleeve (resting) */}
          <path d="M78 156 C60 160 49 181 51 201 C55 210 70 210 76 201 C80 187 86 172 90 163 Z" fill="#182a4e" />
          <path d="M60 190 C64 196 70 198 76 196" fill="none" stroke="#2a3f6d" strokeWidth="2.4" strokeLinecap="round" opacity="0.7" />

          {/* Hoodie body */}
          <path d="M78 153 C88 147 132 147 142 153 C154 171 158 199 152 215 C136 223 84 223 68 215 C62 199 66 171 78 153 Z" fill={`url(#${ids.hoodie})`} />
          <path d="M110 154 C106 176 106 198 108 219" fill="none" stroke="#0b1528" strokeWidth="2.6" opacity="0.55" />
          <path d="M94 160 C89 178 89 200 94 218" fill="none" stroke="#2c416f" strokeWidth="2.2" opacity="0.55" />
          <path d="M74 208 C90 216 130 216 146 208" fill="none" stroke="#0b1528" strokeWidth="2.2" opacity="0.4" />

          {/* X emblem */}
          <g transform="translate(128 168)" stroke="#a9d1ff" strokeWidth="4.8" strokeLinecap="round">
            <path d="M0 0 L15 15" />
            <path d="M15 0 L0 15" />
          </g>

          {/* Waving arm */}
          <g className="xc-arm">
            <path d="M141 155 C156 148 172 150 182 157 C189 162 188 173 181 177 C169 181 155 179 145 174 Z" fill="#182a4e" />
            <path d="M170 151 C174 156 176 166 174 176" fill="none" stroke="#2a3f6d" strokeWidth="2.4" strokeLinecap="round" opacity="0.7" />
            <circle cx="181" cy="151" r="6.6" fill={`url(#${ids.body})`} stroke="#cfdbf3" strokeWidth="1" />
            <circle cx="189" cy="165" r="13.8" fill={`url(#${ids.body})`} stroke="#cfdbf3" strokeWidth="1.2" />
            <path d="M181 161 C185 163.5 189 163.5 194 161" fill="none" stroke="#b9c9ea" strokeWidth="1.8" strokeLinecap="round" />
          </g>
        </g>

        <Sparkle x={30} y={38} scale={1} />
        <Sparkle x={196} y={46} scale={0.72} className="xc-spark xc-spark-2" />
      </svg>
    </span>
  );
}
