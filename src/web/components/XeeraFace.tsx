import { useId } from "react";

export type XeeraMood = "idle" | "thinking" | "happy" | "listening";

/**
 * Xeera's character: a soft, friendly cat-eared robot with a light face screen,
 * simple navy eyes, a gentle smile and a navy hoodie with an X on the chest —
 * tuned to Vaultio's calmer blue with gentle shading instead of sci-fi glow.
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
    face: `xc-face-${raw}`,
    body: `xc-body-${raw}`,
    hoodie: `xc-hoodie-${raw}`,
    hoodieHi: `xc-hhood-${raw}`,
    halo: `xc-halo-${raw}`,
  };
}

const EYE_INK = "#24365a";

function Defs({ ids }: { ids: ReturnType<typeof useSvgIds> }) {
  return (
    <defs>
      <radialGradient id={ids.head} cx="30%" cy="20%" r="88%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="45%" stopColor="#f4f7fd" />
        <stop offset="80%" stopColor="#e2eaf8" />
        <stop offset="100%" stopColor="#cfdcf2" />
      </radialGradient>
      <linearGradient id={ids.headShade} x1="50%" y1="55%" x2="50%" y2="100%">
        <stop offset="0%" stopColor="#a9bfe6" stopOpacity="0" />
        <stop offset="100%" stopColor="#a9bfe6" stopOpacity="0.38" />
      </linearGradient>
      <linearGradient id={ids.ear} x1="18%" y1="0%" x2="82%" y2="100%">
        <stop offset="0%" stopColor="#7aa4f8" />
        <stop offset="48%" stopColor="#4e7ee8" />
        <stop offset="100%" stopColor="#3d66cf" />
      </linearGradient>
      <radialGradient id={ids.earInner} cx="38%" cy="28%" r="85%">
        <stop offset="0%" stopColor="#f4f9ff" />
        <stop offset="50%" stopColor="#d6e6ff" />
        <stop offset="100%" stopColor="#a9c8fb" />
      </radialGradient>
      <linearGradient id={ids.face} x1="50%" y1="0%" x2="50%" y2="100%">
        <stop offset="0%" stopColor="#f2f7ff" />
        <stop offset="100%" stopColor="#e3edfc" />
      </linearGradient>
      <linearGradient id={ids.body} x1="18%" y1="0%" x2="84%" y2="100%">
        <stop offset="0%" stopColor="#ffffff" />
        <stop offset="52%" stopColor="#eef3fc" />
        <stop offset="100%" stopColor="#d2ddf2" />
      </linearGradient>
      <linearGradient id={ids.hoodie} x1="18%" y1="0%" x2="84%" y2="100%">
        <stop offset="0%" stopColor="#4565a3" />
        <stop offset="45%" stopColor="#2e4a7e" />
        <stop offset="100%" stopColor="#213962" />
      </linearGradient>
      <linearGradient id={ids.hoodieHi} x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stopColor="#9db9f0" stopOpacity="0.45" />
        <stop offset="100%" stopColor="#9db9f0" stopOpacity="0" />
      </linearGradient>
      <radialGradient id={ids.halo} cx="50%" cy="50%" r="50%">
        <stop offset="0%" stopColor="#2f6cf2" stopOpacity="0.1" />
        <stop offset="65%" stopColor="#2f6cf2" stopOpacity="0.03" />
        <stop offset="100%" stopColor="#2f6cf2" stopOpacity="0" />
      </radialGradient>
    </defs>
  );
}

function Eyes({
  leftX,
  rightX,
  cy,
  rx,
  ry,
  arcSpan,
}: {
  leftX: number;
  rightX: number;
  cy: number;
  rx: number;
  ry: number;
  arcSpan: number;
}) {
  const half = arcSpan / 2;
  const peak = cy - ry * 1.95;
  const baseY = cy + ry * 0.42;
  const arc = (cx: number) => `M${cx - half} ${baseY} Q${cx} ${peak} ${cx + half} ${baseY}`;
  return (
    <>
      <g className="xc-eyes xc-eyes-happy">
        <path d={arc(leftX)} fill="none" stroke={EYE_INK} strokeWidth={ry * 0.56} strokeLinecap="round" transform={`rotate(-6 ${leftX} ${cy})`} />
        <path d={arc(rightX)} fill="none" stroke={EYE_INK} strokeWidth={ry * 0.56} strokeLinecap="round" transform={`rotate(6 ${rightX} ${cy})`} />
      </g>
      <g className="xc-eyes-open">
        <g className="xc-eye-open xc-eye-open-l">
          <ellipse cx={leftX} cy={cy} rx={rx} ry={ry} fill={EYE_INK} />
          <circle cx={leftX - rx * 0.3} cy={cy - ry * 0.34} r={rx * 0.3} fill="#ffffff" opacity="0.92" />
          <circle cx={leftX + rx * 0.32} cy={cy + ry * 0.36} r={rx * 0.14} fill="#ffffff" opacity="0.5" />
        </g>
        <g className="xc-eye-open xc-eye-open-r">
          <ellipse cx={rightX} cy={cy} rx={rx} ry={ry} fill={EYE_INK} />
          <circle cx={rightX - rx * 0.3} cy={cy - ry * 0.34} r={rx * 0.3} fill="#ffffff" opacity="0.92" />
          <circle cx={rightX + rx * 0.32} cy={cy + ry * 0.36} r={rx * 0.14} fill="#ffffff" opacity="0.5" />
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
        <circle cx="80" cy="84" r="72" fill={`url(#${ids.halo})`} />
        <g className="xc-float xc-float-face">
          {/* Soft cat ears */}
          <path d="M50 70 C40 58 31 42 28 26 Q27 18 34 18 C47 18 63 26 75 42 Z" fill={`url(#${ids.ear})`} stroke="#3f6bd4" strokeWidth="2.2" strokeLinejoin="round" />
          <path d="M110 70 C120 58 129 42 132 26 Q133 18 126 18 C113 18 97 26 85 42 Z" fill={`url(#${ids.ear})`} stroke="#3f6bd4" strokeWidth="2.2" strokeLinejoin="round" />
          <path className="xc-ear-inner" d="M51 62 C43 52 36 40 33 29 C44 29 57 35 67 46 Z" fill={`url(#${ids.earInner})`} />
          <path className="xc-ear-inner" d="M109 62 C117 52 124 40 127 29 C116 29 103 35 93 46 Z" fill={`url(#${ids.earInner})`} />

          {/* Rounded head */}
          <rect x="24" y="36" width="112" height="96" rx="46" fill={`url(#${ids.head})`} stroke="#d5e0f4" strokeWidth="1.4" />
          <rect x="24" y="36" width="112" height="96" rx="46" fill={`url(#${ids.headShade})`} opacity="0.5" />
          <path d="M40 58 C46 49 58 44 72 43" fill="none" stroke="#ffffff" strokeOpacity="0.85" strokeWidth="4" strokeLinecap="round" />

          {/* Light, friendly face screen */}
          <rect x="42" y="58" width="76" height="54" rx="25" fill={`url(#${ids.face})`} stroke="#dbe6f8" strokeWidth="1.1" />
          <ellipse cx="53" cy="98" rx="5.5" ry="3.2" fill="#ffb3a2" opacity="0.42" />
          <ellipse cx="107" cy="98" rx="5.5" ry="3.2" fill="#ffb3a2" opacity="0.42" />

          <Eyes leftX={62} rightX={98} cy={84} rx={7} ry={9} arcSpan={17} />
          <path d="M72 99 Q80 104.5 88 99" fill="none" stroke="#2c3f66" strokeWidth="2.5" strokeLinecap="round" />

          {/* Thinking dots */}
          <g className="xc-think-dots" fill="#93b4f0">
            <circle cx="118" cy="34" r="3" />
            <circle cx="128" cy="27" r="3" />
            <circle cx="138" cy="20" r="3" />
          </g>
        </g>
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
        <ellipse cx="110" cy="241" rx="52" ry="6.5" fill="#0d1b2e" opacity="0.1" />
        <circle cx="110" cy="140" r="108" fill={`url(#${ids.halo})`} />

        <g className="xc-float">
          {/* Soft cat ears */}
          <path d="M74 78 C62 64 50 44 47 27 Q46 19 54 19 C70 19 90 29 104 47 Z" fill={`url(#${ids.ear})`} stroke="#3f6bd4" strokeWidth="2.6" strokeLinejoin="round" />
          <path d="M146 78 C158 64 170 44 173 27 Q174 19 166 19 C150 19 130 29 116 47 Z" fill={`url(#${ids.ear})`} stroke="#3f6bd4" strokeWidth="2.6" strokeLinejoin="round" />
          <path className="xc-ear-inner" d="M74 70 C64 58 54 42 51 30 C64 30 80 37 93 49 Z" fill={`url(#${ids.earInner})`} />
          <path className="xc-ear-inner" d="M146 70 C156 58 166 42 169 30 C156 30 140 37 127 49 Z" fill={`url(#${ids.earInner})`} />

          {/* Rounded head */}
          <rect x="40" y="36" width="140" height="114" rx="56" fill={`url(#${ids.head})`} stroke="#d5e0f4" strokeWidth="1.6" />
          <rect x="40" y="36" width="140" height="114" rx="56" fill={`url(#${ids.headShade})`} opacity="0.5" />
          <path d="M58 62 C66 51 82 45 100 44" fill="none" stroke="#ffffff" strokeOpacity="0.85" strokeWidth="5" strokeLinecap="round" />

          {/* Light, friendly face screen */}
          <rect x="62" y="60" width="96" height="70" rx="32" fill={`url(#${ids.face})`} stroke="#dbe6f8" strokeWidth="1.2" />
          <ellipse cx="78" cy="104" rx="6.5" ry="3.8" fill="#ffb3a2" opacity="0.42" />
          <ellipse cx="142" cy="104" rx="6.5" ry="3.8" fill="#ffb3a2" opacity="0.42" />

          <Eyes leftX={90} rightX={130} cy={90} rx={8.5} ry={10.5} arcSpan={20} />
          <path d="M100 108 Q110 114 120 108" fill="none" stroke="#2c3f66" strokeWidth="2.6" strokeLinecap="round" />

          {/* Thinking dots */}
          <g className="xc-think-dots" fill="#93b4f0">
            <circle cx="176" cy="30" r="3.4" />
            <circle cx="188" cy="22" r="3.4" />
            <circle cx="200" cy="14" r="3.4" />
          </g>

          {/* Legs */}
          <rect x="88" y="208" width="20" height="30" rx="10" fill={`url(#${ids.body})`} />
          <rect x="112" y="208" width="20" height="30" rx="10" fill={`url(#${ids.body})`} />
          <rect x="88" y="208" width="20" height="14" rx="7" fill="#a9bfe6" opacity="0.3" />
          <rect x="112" y="208" width="20" height="14" rx="7" fill="#a9bfe6" opacity="0.3" />

          {/* Soft boots */}
          <g>
            <path d="M70 228 C70 222 74 219 80 219 L104 219 C111 219 115 223 115 229 L115 236 C115 241 111 244 104 244 L80 244 C74 244 70 240 70 235 Z" fill={`url(#${ids.body})`} stroke="#d5e0f4" strokeWidth="1.2" />
            <rect x="70" y="237" width="45" height="8" rx="4" fill="#4f80f0" />
            <rect x="70" y="241.5" width="45" height="3.5" rx="1.75" fill="#3f6bd4" opacity="0.6" />
            <path d="M82 226 C89 231 100 231 107 226" fill="none" stroke="#b9c9e8" strokeWidth="2.2" strokeLinecap="round" />
            <path d="M105 228 C105 222 109 219 115 219 L139 219 C146 219 150 223 150 229 L150 236 C150 241 146 244 139 244 L115 244 C109 244 105 240 105 235 Z" fill={`url(#${ids.body})`} stroke="#d5e0f4" strokeWidth="1.2" />
            <rect x="105" y="237" width="45" height="8" rx="4" fill="#4f80f0" />
            <rect x="105" y="241.5" width="45" height="3.5" rx="1.75" fill="#3f6bd4" opacity="0.6" />
            <path d="M117 226 C124 231 135 231 142 226" fill="none" stroke="#b9c9e8" strokeWidth="2.2" strokeLinecap="round" />
          </g>

          {/* Hoodie collar */}
          <path d="M62 144 C76 129 144 129 158 144 C170 156 166 174 153 178 L67 178 C54 174 50 156 62 144 Z" fill="#233c6b" />
          <path d="M74 150 C88 141 132 141 146 150" fill="none" stroke="#4a69a3" strokeWidth="2.6" strokeLinecap="round" opacity="0.6" />

          {/* Left sleeve (resting) */}
          <path d="M80 157 C62 161 50 182 52 202 C56 212 72 212 78 202 C82 188 88 173 92 164 Z" fill="#2c4a80" />
          <path d="M62 186 C66 194 72 198 78 198" fill="none" stroke="#4f6fa8" strokeWidth="2.4" strokeLinecap="round" opacity="0.55" />

          {/* Hoodie body */}
          <path d="M80 155 C90 148 130 148 140 155 C152 173 156 200 150 217 C134 225 86 225 70 217 C64 200 68 173 80 155 Z" fill={`url(#${ids.hoodie})`} />
          <path d="M82 157 C90 151 104 149 112 149 L100 222 C86 222 76 220 70 217 C64 200 68 173 82 157 Z" fill={`url(#${ids.hoodieHi})`} opacity="0.45" />
          <path d="M110 156 C106 178 106 200 108 222" fill="none" stroke="#1b3057" strokeWidth="2.6" opacity="0.4" />
          <path d="M95 162 C90 180 90 202 95 221" fill="none" stroke="#5474ad" strokeWidth="2.2" opacity="0.5" />
          <path d="M74 208 C90 217 130 217 146 208" fill="none" stroke="#1b3057" strokeWidth="2.2" opacity="0.35" />

          {/* X emblem */}
          <g transform="translate(126 167)">
            <g stroke="#7fa6ef" strokeWidth="7.4" strokeLinecap="round" opacity="0.35">
              <path d="M0 0 L16 16" />
              <path d="M16 0 L0 16" />
            </g>
            <g stroke="#e2eeff" strokeWidth="4.8" strokeLinecap="round">
              <path d="M0 0 L16 16" />
              <path d="M16 0 L0 16" />
            </g>
          </g>

          {/* Waving arm */}
          <g className="xc-arm">
            <path d="M139 155 C155 148 172 149 184 156 C191 161 190 174 181 178 C168 182 154 180 144 175 Z" fill="#2c4a80" />
            <path d="M166 152 C172 158 175 168 173 178" fill="none" stroke="#4f6fa8" strokeWidth="2.4" strokeLinecap="round" opacity="0.55" />
            <ellipse cx="181" cy="168" rx="5.6" ry="11.4" fill="#233c6b" transform="rotate(16 181 168)" />
            <circle cx="179" cy="149" r="7" fill={`url(#${ids.body})`} stroke="#cfdcf3" strokeWidth="1.2" />
            <circle cx="188" cy="164" r="14.2" fill={`url(#${ids.body})`} stroke="#cfdcf3" strokeWidth="1.3" />
            <path d="M180 160 C184 162.6 189 162.6 194 160" fill="none" stroke="#b3c5e8" strokeWidth="1.9" strokeLinecap="round" />
            <path d="M183 170 C187 172 191 171.5 194 169" fill="none" stroke="#b3c5e8" strokeWidth="1.7" strokeLinecap="round" opacity="0.8" />
          </g>
        </g>
      </svg>
    </span>
  );
}
