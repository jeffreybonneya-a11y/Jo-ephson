import React from 'react';

interface ChristmasDecorationProps {
  enabled: boolean;
}

/**
 * Subtle warm fairy lights and miniature star accents along the bottom edge of the fixed navbar.
 * Renders nothing when Christmas mode is disabled.
 */
export function ChristmasHeaderLights({ enabled }: ChristmasDecorationProps) {
  if (!enabled) return null;

  const bulbs = [
    { cx: 40, cy: 8, color: '#F59E0B', alt: false },
    { cx: 110, cy: 10, color: '#10B981', alt: true },
    { cx: 185, cy: 7, color: '#FDE68A', alt: false },
    { cx: 260, cy: 10, color: '#EF4444', alt: true },
    { cx: 340, cy: 8, color: '#F59E0B', alt: false },
    { cx: 420, cy: 10, color: '#10B981', alt: true },
    { cx: 500, cy: 7, color: '#FDE68A', alt: false },
    { cx: 580, cy: 10, color: '#EF4444', alt: true },
    { cx: 660, cy: 8, color: '#F59E0B', alt: false },
    { cx: 740, cy: 10, color: '#10B981', alt: true },
    { cx: 820, cy: 7, color: '#FDE68A', alt: false },
    { cx: 900, cy: 10, color: '#EF4444', alt: true },
    { cx: 980, cy: 8, color: '#F59E0B', alt: false },
    { cx: 1060, cy: 10, color: '#10B981', alt: true },
    { cx: 1140, cy: 7, color: '#FDE68A', alt: false },
    { cx: 1210, cy: 9, color: '#F59E0B', alt: true },
  ];

  return (
    <div
      aria-hidden="true"
      data-christmas-element="header-lights"
      className="pointer-events-none select-none absolute left-0 right-0 -bottom-[11px] h-[14px] overflow-hidden z-20"
    >
      <svg
        viewBox="0 0 1250 14"
        preserveAspectRatio="none"
        className="w-full h-full block"
      >
        {/* Fine gold wire looping gently beneath the header border */}
        <path
          d="M0,2 Q75,10 150,2 T300,2 T450,2 T600,2 T750,2 T900,2 T1050,2 T1250,2"
          fill="none"
          stroke="rgba(245, 158, 11, 0.35)"
          strokeWidth="1.2"
        />
        {bulbs.map((bulb, idx) => (
          <g
            key={idx}
            className={bulb.alt ? 'christmas-soft-glow-alt' : 'christmas-soft-glow'}
          >
            <circle cx={bulb.cx} cy={bulb.cy} r="5.5" fill={bulb.color} opacity="0.16" />
            <circle cx={bulb.cx} cy={bulb.cy} r="2.6" fill={bulb.color} />
          </g>
        ))}
      </svg>
    </div>
  );
}

/**
 * Tasteful evergreen & gold Christmas garland strip near the top of the homepage.
 * Designed strictly in DataGhanaNow's dark navy & gold palette.
 * Renders nothing when Christmas mode is disabled.
 */
export function ChristmasHomepageGarland({ enabled }: ChristmasDecorationProps) {
  if (!enabled) return null;

  return (
    <div
      aria-hidden="true"
      data-christmas-element="homepage-garland"
      className="pointer-events-none select-none relative w-full overflow-hidden rounded-2xl bg-gradient-to-r from-[#0B132B]/95 via-[#0E1B3A]/95 to-[#0B132B]/95 border border-amber-400/35 px-3 sm:px-5 py-2 shadow-[0_6px_24px_rgba(0,0,0,0.35)]"
    >
      {/* Subtle pine-and-gold SVG garland along the upper edge */}
      <svg
        viewBox="0 0 1000 20"
        preserveAspectRatio="none"
        className="absolute inset-x-0 top-0 w-full h-4 opacity-90"
      >
        <path
          d="M0,4 Q62,15 125,5 T250,5 T375,5 T500,5 T625,5 T750,5 T875,5 T1000,4"
          fill="none"
          stroke="#065F46"
          strokeWidth="3.2"
          strokeLinecap="round"
        />
        <path
          d="M0,4 Q62,15 125,5 T250,5 T375,5 T500,5 T625,5 T750,5 T875,5 T1000,4"
          fill="none"
          stroke="#F59E0B"
          strokeWidth="0.9"
          strokeDasharray="6 10"
          opacity="0.75"
        />
        {[80, 210, 340, 500, 660, 790, 920].map((x, i) => (
          <g key={x}>
            <circle
              cx={x}
              cy={11}
              r={i % 2 === 0 ? 3 : 2.6}
              fill={i % 3 === 0 ? '#F59E0B' : i % 3 === 1 ? '#DC2626' : '#FDE68A'}
            />
          </g>
        ))}
      </svg>

      {/* Compact festive accent label — stays unobstructed and preserves page flow */}
      <div className="relative z-10 flex items-center justify-center gap-2.5 pt-1.5 text-center">
        {/* Left 4-point star */}
        <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 text-amber-400 shrink-0" fill="currentColor">
          <path d="M12 1l2.4 7.6L22 11l-7.6 2.4L12 21l-2.4-7.6L2 11l7.6-2.4z" />
        </svg>

        <span className="text-[11px] sm:text-xs font-extrabold tracking-[0.14em] uppercase bg-gradient-to-r from-amber-200 via-amber-400 to-emerald-300 bg-clip-text text-transparent">
          Season&apos;s Greetings • Festive Data &amp; Digital Deals
        </span>

        {/* Right delicate ornament */}
        <svg viewBox="0 0 24 24" className="w-3.5 h-3.5 text-amber-400 shrink-0" fill="none">
          <path d="M10 3h4v2h-4z" fill="#FDE68A" />
          <circle cx="12" cy="13" r="6.5" fill="#B91C1C" stroke="#F59E0B" strokeWidth="1.5" />
          <circle cx="10" cy="11" r="1.4" fill="#FDE68A" opacity="0.65" />
        </svg>
      </div>
    </div>
  );
}

/**
 * Light ambient snowflakes, gold stars, and delicate corner ornaments around the storefront margins.
 * Strictly pointer-events-none and placed behind interactive content so buttons, cards, checkout,
 * and the floating WhatsApp widget remain 100% unobstructed.
 */
export function ChristmasAmbientAccents({ enabled }: ChristmasDecorationProps) {
  if (!enabled) return null;

  return (
    <div
      aria-hidden="true"
      data-christmas-element="ambient-accents"
      className="pointer-events-none select-none fixed inset-0 overflow-hidden z-[5]"
    >
      {/* Top-left delicate snowflake */}
      <svg
        viewBox="0 0 32 32"
        className="hidden sm:block absolute top-24 left-4 w-6 h-6 text-amber-300/35 christmas-soft-float"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      >
        <path d="M16 3v26M3 16h26M6.8 6.8l18.4 18.4M25.2 6.8L6.8 25.2" />
        <circle cx="16" cy="16" r="2.2" fill="currentColor" />
      </svg>

      {/* Top-right warm ornament + pine sprig */}
      <svg
        viewBox="0 0 40 48"
        className="hidden sm:block absolute top-20 right-5 w-7 h-9 opacity-45 christmas-soft-glow"
        fill="none"
      >
        <line x1="20" y1="0" x2="20" y2="14" stroke="#F59E0B" strokeWidth="1.2" />
        <rect x="16" y="13" width="8" height="4" rx="1" fill="#FDE68A" />
        <circle cx="20" cy="28" r="10" fill="#0B132B" stroke="#F59E0B" strokeWidth="1.6" />
        <path d="M14 28h12M20 22v12" stroke="#10B981" strokeWidth="1.2" opacity="0.7" />
        <circle cx="20" cy="28" r="2.5" fill="#EF4444" />
      </svg>

      {/* Mid-left subtle 4-point star */}
      <svg
        viewBox="0 0 24 24"
        className="hidden md:block absolute top-[44%] left-3 w-4 h-4 text-amber-400/30 christmas-soft-glow-alt"
        fill="currentColor"
      >
        <path d="M12 1l2 7 7 2-7 2-2 7-2-7-7-2 7-2z" />
      </svg>

      {/* Mid-right subtle snowflake */}
      <svg
        viewBox="0 0 32 32"
        className="hidden md:block absolute top-[52%] right-4 w-5 h-5 text-emerald-300/25 christmas-soft-float"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      >
        <path d="M16 4v24M4 16h24M7.5 7.5l17 17M24.5 7.5l-17 17" />
      </svg>

      {/* Lower-left small star + snowflake cluster (kept away from bottom-right WhatsApp button) */}
      <svg
        viewBox="0 0 24 24"
        className="absolute bottom-24 left-3 sm:left-6 w-4 h-4 text-amber-300/30 christmas-soft-glow"
        fill="currentColor"
      >
        <path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8z" />
      </svg>
    </div>
  );
}
