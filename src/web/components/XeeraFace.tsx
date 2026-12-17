import { useId } from "react";

export type XeeraMood = "idle" | "thinking" | "happy" | "listening";

/**
 * Xeera's face: a friendly blue orb-bot that blinks, glances around, floats and
 * changes expression. It is the recognizable character for Xeera everywhere —
 * landing page, discovery chat, and the workspace chat avatar.
 */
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
  const rawId = useId();
  const uid = rawId.replace(/[^a-zA-Z0-9]/g, "");
  const headGrad = `xf-head-${uid}`;
  const glowGrad = `xf-glow-${uid}`;
  const happy = mood === "happy";
  const thinking = mood === "thinking";
  const listening = mood === "listening";

  return (
    <span
      className={`xf xf-${mood}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <svg className="xf-svg" viewBox="0 0 120 120" width={size} height={size} focusable="false">
        <defs>
          <radialGradient id={glowGrad} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#60a5fa" stopOpacity="0.5" />
            <stop offset="65%" stopColor="#3b82f6" stopOpacity="0.14" />
            <stop offset="100%" stopColor="#3b82f6" stopOpacity="0" />
          </radialGradient>
          <linearGradient id={headGrad} x1="18%" y1="8%" x2="86%" y2="96%">
            <stop offset="0%" stopColor="#6aa5ff" />
            <stop offset="46%" stopColor="#2f6cf2" />
            <stop offset="100%" stopColor="#1b4cc7" />
          </linearGradient>
        </defs>

        <circle cx="60" cy="62" r="58" fill={`url(#${glowGrad})`} className="xf-glow" />

        {thinking ? (
          <g className="xf-orbit">
            <circle cx="60" cy="60" r="52" fill="none" stroke="#3b82f6" strokeOpacity="0.5" strokeWidth="2.4" strokeLinecap="round" strokeDasharray="3 12" />
          </g>
        ) : null}
        {listening ? (
          <>
            <circle cx="60" cy="60" r="50" fill="none" stroke="#3b82f6" strokeOpacity="0.34" strokeWidth="2" className="xf-ring xf-ring-1" />
            <circle cx="60" cy="60" r="50" fill="none" stroke="#3b82f6" strokeOpacity="0.22" strokeWidth="2" className="xf-ring xf-ring-2" />
          </>
        ) : null}

        <g className="xf-bob">
          {/* Spark */}
          <g className="xf-spark">
            <path d="M98 13 l3.1 6.4 6.6 1 -4.8 4.7 1.2 6.6 -6.1 -3.2 -6.1 3.2 1.2 -6.6 -4.8 -4.7 6.6 -1z" fill="#93c5fd" />
          </g>

          {/* Side pods */}
          <rect x="7" y="50" width="10" height="22" rx="5" fill="#3b82f6" />
          <rect x="103" y="50" width="10" height="22" rx="5" fill="#1b4cc7" />

          {/* Head */}
          <rect x="14" y="18" width="92" height="86" rx="31" fill={`url(#${headGrad})`} />
          <path d="M28 35 C34 26 46 22 59 22 C46 26 38 32 34 43 Z" fill="#ffffff" opacity="0.24" />

          {/* Blush */}
          <ellipse cx="32" cy="77" rx="7" ry="4.2" fill="#bfdbfe" opacity="0.5" />
          <ellipse cx="88" cy="77" rx="7" ry="4.2" fill="#bfdbfe" opacity="0.5" />

          {/* Eyes */}
          {happy ? (
            <g fill="none" stroke="#ffffff" strokeWidth="5.4" strokeLinecap="round" className="xf-happy-eyes">
              <path d="M32 60 Q43 47 54 60" />
              <path d="M66 60 Q77 47 88 60" />
            </g>
          ) : (
            <g className="xf-eyes">
              <g className="xf-eye xf-eye-l">
                <ellipse cx="43" cy="57" rx="10.5" ry="12.5" fill="#ffffff" />
                <g className="xf-pupil">
                  <circle cx="43" cy="58" r="5.4" fill="#0d1b2e" />
                  <circle cx="45" cy="55.4" r="1.9" fill="#ffffff" />
                </g>
              </g>
              <g className="xf-eye xf-eye-r">
                <ellipse cx="77" cy="57" rx="10.5" ry="12.5" fill="#ffffff" />
                <g className="xf-pupil">
                  <circle cx="77" cy="58" r="5.4" fill="#0d1b2e" />
                  <circle cx="79" cy="55.4" r="1.9" fill="#ffffff" />
                </g>
              </g>
            </g>
          )}

          {/* Mouth */}
          {happy ? (
            <path d="M46 77 Q60 98 74 77 Z" fill="#ffffff" opacity="0.96" className="xf-mouth-happy" />
          ) : thinking ? (
            <circle cx="60" cy="84" r="4.2" fill="#ffffff" opacity="0.94" className="xf-mouth-o" />
          ) : listening ? (
            <path d="M51 82 Q60 89 69 82" fill="none" stroke="#ffffff" strokeWidth="4.4" strokeLinecap="round" opacity="0.95" />
          ) : (
            <path d="M48 80 Q60 91 72 80" fill="none" stroke="#ffffff" strokeWidth="4.6" strokeLinecap="round" opacity="0.95" />
          )}
        </g>
      </svg>
    </span>
  );
}
