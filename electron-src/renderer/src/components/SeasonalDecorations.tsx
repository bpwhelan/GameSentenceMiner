const SNOWFLAKE_ARMS = [0, 60, 120, 180, 240, 300] as const;

const FAIRY_LIGHTS = [
  { x: 26, y: 7.7, color: "#f3c252", phase: "a" },
  { x: 56, y: 10.2, color: "#df5555", phase: "b" },
  { x: 86, y: 8.3, color: "#4cb875", phase: "c" },
  { x: 130, y: 8.3, color: "#6dc0f7", phase: "a" },
  { x: 160, y: 10.2, color: "#f3c252", phase: "b" },
  { x: 190, y: 7.7, color: "#df5555", phase: "c" },
] as const;

const SNOW_FLURRIES = [
  { id: 1, crystal: true },
  { id: 2, crystal: false },
  { id: 3, crystal: true },
  { id: 4, crystal: false },
  { id: 5, crystal: true },
  { id: 6, crystal: false },
  { id: 7, crystal: true },
  { id: 8, crystal: false },
  { id: 9, crystal: true },
] as const;

function Cobweb({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 96 72" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="0.8" strokeLinecap="round">
        <path d="M0 0h95M0 0l90 22M0 0l72 45M0 0l44 64M0 0l17 71M0 0v72" />
        <path d="M22 0q-3 3-2 5-5 0-5 5-6-1-6 4-5-2-6 2-2-1-3 0M45 0q-6 6-3 10-8 0-9 10-9-2-13 9-9-4-12 5-4-3-8 0M69 0q-8 10-4 16-13 1-14 16-14-4-19 14-14-6-19 9-7-4-13 0M94 0q-11 13-7 21-17 1-18 22-19-5-27 18-18-7-24 11" />
      </g>
    </svg>
  );
}

function SnowflakeGlyph({
  cx,
  cy,
  r,
  rotate = 0,
  opacity,
}: {
  cx: number;
  cy: number;
  r: number;
  rotate?: number;
  opacity?: number;
}) {
  const outerY = -r * 0.64;
  const outerTipY = -r * 0.82;
  const outerDx = r * 0.22;
  const innerY = -r * 0.36;
  const innerTipY = -r * 0.48;
  const innerDx = r * 0.13;
  return (
    <g
      transform={`translate(${cx} ${cy}) rotate(${rotate})`}
      fill="none"
      stroke="currentColor"
      strokeWidth={Math.max(0.7, r * 0.055)}
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity={opacity}
    >
      {SNOWFLAKE_ARMS.map((angle) => (
        <g key={angle} transform={`rotate(${angle})`}>
          <path d={`M0 0V${-r}`} />
          <path d={`M${-outerDx} ${outerTipY}L0 ${outerY}L${outerDx} ${outerTipY}`} />
          {r >= 10 ? (
            <path d={`M${-innerDx} ${innerTipY}L0 ${innerY}L${innerDx} ${innerTipY}`} />
          ) : null}
        </g>
      ))}
      <circle cx={0} cy={0} r={Math.max(0.9, r * 0.14)} />
    </g>
  );
}

function ChristmasBough() {
  return (
    <svg className="seasonal-christmas-bough" viewBox="0 0 148 104" focusable="false">
      {/* Sweeping pine stems anchored to the top-right corner */}
      <g fill="none" strokeLinecap="round">
        <path d="M148 3Q114 14 54 7" stroke="#2c6f47" strokeWidth="1.6" />
        <path d="M144 4Q136 34 142 74" stroke="#2c6f47" strokeWidth="1.4" />
        {/* Layered pine needles along the upper bough */}
        <path
          d="M138 6l-10-4M136 7l-6 8M124 8l-9-5M122 9l-6 9M110 9.5l-9-6M108 10l-6 8M95 9.6l-8-6M93 10l-5 8M80 9.2l-8-6M78 9.6l-5 8M67 8.4l-7-5M65 8.8l-5 7"
          stroke="#2f7d4f"
          strokeWidth="1.25"
        />
        <path
          d="M131 7l-8-5M129 8l-5 7M116 9l-8-5M114 9.5l-5 7M102 9.6l-7-5M100 10l-4 7M87 9.5l-7-5M85 9.8l-4 7M73 8.8l-6-5M71 9.2l-4 6M59 7.5l-6-4M58 8l-4 6"
          stroke="#52ad74"
          strokeWidth="1"
        />
        {/* Pine needles cascading down the right edge */}
        <path
          d="M142 18l-8 5M142 20l5 7M140 31l-9 5M140 33l6 7M139 45l-9 4M139 47l7 6M140 58l-8 5M140 60l6 6M141 70l-6 5"
          stroke="#2f7d4f"
          strokeWidth="1.2"
        />
        <path
          d="M141 25l-7 4M139 38l-7 4M139 52l-7 4M141 64l-6 4"
          stroke="#52ad74"
          strokeWidth="0.95"
        />
      </g>

      {/* Delicate swaying mini bauble & golden star attached directly to the upper bough */}
      <g className="seasonal-christmas-ornament seasonal-christmas-ornament--bauble">
        <path d="M80 9.2v21.8" fill="none" stroke="#e4bc5c" strokeWidth="0.85" />
        <rect x="78" y="30" width="4" height="2.6" rx="0.8" fill="#e4bc5c" />
        <circle cx="80" cy="39.5" r="6.8" fill="#cf4a4a" />
        <path d="M74 39.5h12" fill="none" stroke="#f2cf78" strokeWidth="1" opacity="0.7" />
        <path d="M76.5 36.2a4.6 4.6 0 0 1 3.2-1.8" fill="none" stroke="#ffe7e7" strokeWidth="1.1" strokeLinecap="round" opacity="0.85" />
      </g>

      <g className="seasonal-christmas-ornament seasonal-christmas-ornament--star">
        <path d="M105 9.6v14.4" fill="none" stroke="#e4bc5c" strokeWidth="0.8" />
        <path
          d="M105 24l1.4 3.4 3.4 1.4-3.4 1.4-1.4 3.4-1.4-3.4-3.4-1.4 3.4-1.4Z"
          fill="#f0c860"
        />
      </g>

      {/* Holly leaves and crimson berries tucked onto the corner branch junction */}
      <g>
        <path
          d="M130 13c-6-4-14-3-19 2 3 2 3 5 0 7 6 3 13 1 19-6Z"
          fill="#2a7549"
        />
        <path
          d="M132 15c5 5 6 13 2 19-3-3-6-2-8 1-3-6-2-13 5-20Z"
          fill="#358a57"
        />
        <path d="M128 14c-5 1-10 3-14 5M132 17c1 5 1 10 0 14" fill="none" stroke="#64be86" strokeWidth="0.75" opacity="0.6" />
        <circle cx="129" cy="12.5" r="2.7" fill="#d44747" />
        <circle cx="134.5" cy="15.5" r="2.5" fill="#c73d3d" />
        <circle cx="128" cy="17.8" r="2.4" fill="#dd5555" />
        <circle cx="128.2" cy="11.7" r="0.7" fill="#ffe6e6" />
        <circle cx="133.8" cy="14.7" r="0.65" fill="#ffe6e6" />
        <circle cx="127.3" cy="17" r="0.65" fill="#ffe6e6" />
      </g>
    </svg>
  );
}

function ChristmasSnowCorner() {
  return (
    <svg className="seasonal-christmas-snow-corner" viewBox="0 0 116 88" focusable="false">
      <SnowflakeGlyph cx={92} cy={66} r={24} rotate={15} opacity={0.95} />
      <SnowflakeGlyph cx={54} cy={70} r={13} rotate={0} opacity={0.76} />
      <SnowflakeGlyph cx={86} cy={26} r={9.5} rotate={30} opacity={0.62} />
      <g fill="currentColor" opacity={0.55}>
        <circle cx="34" cy="76" r="1.3" />
        <circle cx="64" cy="46" r="1.1" />
        <circle cx="104" cy="36" r="1.2" />
      </g>
    </svg>
  );
}

function ChristmasSnowfall() {
  return (
    <div className="seasonal-snowfall">
      {SNOW_FLURRIES.map((flake) => (
        <span
          key={flake.id}
          className={`seasonal-snow-flake seasonal-snow-flake--${flake.id}`}
        >
          {flake.crystal ? (
            <svg viewBox="-12 -12 24 24" focusable="false">
              <SnowflakeGlyph cx={0} cy={0} r={9.5} />
            </svg>
          ) : (
            <span className="seasonal-snow-dot" />
          )}
        </span>
      ))}
    </div>
  );
}

/** Delicate festive fairy-light swag draped cleanly in the open titlebar drag area. */
export function SeasonalTitlebarDecorations() {
  return (
    <div className="seasonal-titlebar-garland" aria-hidden="true" inert>
      <svg viewBox="0 0 216 26" focusable="false">
        <path
          d="M4 3Q56 17 108 4Q160 17 212 3"
          fill="none"
          stroke="currentColor"
          strokeWidth="1"
          strokeLinecap="round"
          opacity="0.24"
        />
        {FAIRY_LIGHTS.map((bulb, index) => (
          <g
            key={index}
            className={`seasonal-fairy-bulb seasonal-fairy-bulb--${bulb.phase}`}
          >
            <circle cx={bulb.x} cy={bulb.y + 3.6} r="5.4" fill={bulb.color} opacity="0.24" />
            <rect x={bulb.x - 1.1} y={bulb.y - 0.6} width="2.2" height="2" rx="0.5" fill="currentColor" opacity="0.45" />
            <ellipse cx={bulb.x} cy={bulb.y + 3.5} rx="2.1" ry="2.9" fill={bulb.color} />
            <circle cx={bulb.x - 0.6} cy={bulb.y + 2.5} r="0.65" fill="#ffffff" opacity="0.75" />
          </g>
        ))}
        {/* Tiny pine & berry sprigs anchoring the center apex */}
        <path d="M108 4l-7-2M108 4l7-2M108 4l-5 4M108 4l5 4" fill="none" stroke="#3c945f" strokeWidth="1.1" strokeLinecap="round" opacity="0.78" />
        <circle cx="108" cy="4.8" r="1.7" fill="#d84e4e" opacity="0.9" />
      </svg>
    </div>
  );
}

/** Small, non-intrusive seasonal details over the workspace with no effect on layout or input. */
export function SeasonalDecorations() {
  return (
    <>
      <div className="seasonal-cobwebs" aria-hidden="true" inert>
        <Cobweb className="seasonal-cobweb seasonal-cobweb--top" />
        <Cobweb className="seasonal-cobweb seasonal-cobweb--bottom" />
      </div>
      <div className="seasonal-christmas" aria-hidden="true" inert>
        <ChristmasSnowfall />
        <ChristmasBough />
        <ChristmasSnowCorner />
      </div>
    </>
  );
}
