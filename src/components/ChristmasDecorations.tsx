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

interface ChristmasSantaHatProps {
  enabled: boolean;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}

/**
 * Realistic, lightweight SVG Santa hat overlay positioned on the upper-left crown of the header logo.
 * Preserves logo dimensions, leaves DG / wordmark letters unobstructed, never blocks clicks,
 * and returns null cleanly when Christmas mode is disabled.
 */
export function ChristmasSantaHatOverlay({ enabled, size = 'md' }: ChristmasSantaHatProps) {
  if (!enabled) return null;

  const sizeClasses = {
    sm: 'w-6 h-5 -top-[6px] -left-[3px]',
    md: 'w-8 h-6 sm:w-9 sm:h-7 -top-[7px] sm:-top-[10px] -left-[2px] sm:-left-[3px]',
    lg: 'w-11 h-8 sm:w-12 sm:h-9 -top-[10px] sm:-top-[12px] -left-[4px]',
    xl: 'w-14 h-11 sm:w-16 sm:h-12 -top-[12px] sm:-top-[15px] -left-[5px]',
  }[size];

  return (
    <span
      aria-hidden="true"
      data-christmas-element="logo-santa-hat"
      className={`pointer-events-none select-none absolute z-20 -rotate-[12deg] origin-bottom-center drop-shadow-[0_3px_5px_rgba(0,0,0,0.45)] ${sizeClasses}`}
    >
      <svg
        viewBox="0 0 64 50"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="w-full h-full overflow-visible"
      >
        <defs>
          <linearGradient id="dgnSantaHatRed" x1="12" y1="6" x2="48" y2="36" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#EF4444" />
            <stop offset="52%" stopColor="#DC2626" />
            <stop offset="100%" stopColor="#991B1B" />
          </linearGradient>
          <linearGradient id="dgnSantaHatShade" x1="22" y1="18" x2="54" y2="34" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#7F1D1D" stopOpacity="0" />
            <stop offset="100%" stopColor="#450A0A" stopOpacity="0.55" />
          </linearGradient>
          <linearGradient id="dgnSantaFur" x1="8" y1="30" x2="46" y2="46" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="65%" stopColor="#F8FAFC" />
            <stop offset="100%" stopColor="#CBD5E1" />
          </linearGradient>
          <radialGradient id="dgnSantaPom" cx="0.38" cy="0.35" r="0.65">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="70%" stopColor="#F1F5F9" />
            <stop offset="100%" stopColor="#94A3B8" />
          </radialGradient>
        </defs>

        {/* Main red felt crown draping gently to the right */}
        <path
          d="M11 33C13 18 22 6 35 6C44 6 50 12 52 21C53 24 51 27 48 27C44 27 42 22 39 20C38 25 39 30 40 34L11 33Z"
          fill="url(#dgnSantaHatRed)"
          stroke="#7F1D1D"
          strokeWidth="0.9"
          strokeLinejoin="round"
        />

        {/* Soft fabric crease & shadow along the fold */}
        <path
          d="M27 12C33 13 38 17 41 24C44 25 48 25 51 22C50 14 44 7 35 7C31 7 29 9 27 12Z"
          fill="url(#dgnSantaHatShade)"
        />

        {/* Subtle warm fabric highlight */}
        <path
          d="M16 29C18 19 24 11 32 9"
          stroke="#FCA5A5"
          strokeWidth="1.6"
          strokeLinecap="round"
          opacity="0.45"
        />

        {/* Fluffy white fur pom-pom at drooping tip */}
        <circle
          cx="52.5"
          cy="24.5"
          r="5.6"
          fill="url(#dgnSantaPom)"
          stroke="#CBD5E1"
          strokeWidth="0.7"
        />

        {/* Fluffy scalloped white fur trim */}
        <path
          d="M9 36C7.2 36 6 34.4 6.6 32.8C7.2 31.3 8.9 30.7 10.6 31.2C12 29.6 14.8 29.4 16.6 30.6C18.6 29.2 21.8 29.2 23.8 30.6C25.8 29.2 29 29.2 31 30.6C32.8 29.4 35.6 29.6 37 31.2C38.8 30.8 40.5 31.6 41 33.2C41.5 34.8 40.3 36.4 38.6 36.5C37.2 38 34.5 38.2 32.7 37.2C30.7 38.5 27.6 38.6 25.5 37.3C23.4 38.6 20.3 38.6 18.2 37.3C16.2 38.3 13.4 38.1 12 36.7C10.9 36.6 9.8 36.4 9 36Z"
          fill="url(#dgnSantaFur)"
          stroke="#CBD5E1"
          strokeWidth="0.8"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}
