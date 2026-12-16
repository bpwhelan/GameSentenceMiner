const SWAG_WIDTH = 144;
const SWAG_COUNT = 14;
const GARLAND_WIDTH = SWAG_WIDTH * SWAG_COUNT;

const BULB_PALETTE = [
  { key: "red", color: "#f04747", core: "#ffb8b8", glow: "#ff5454" },
  { key: "gold", color: "#f5be3b", core: "#fff3c4", glow: "#ffd15c" },
  { key: "green", color: "#32c46d", core: "#c7ffe0", glow: "#42e082" },
  { key: "blue", color: "#4ab6f7", core: "#d8f2ff", glow: "#68caff" },
] as const;

const SWAG_BULB_SLOTS = [
  { dx: 22, y: 6.4, tilt: -12 },
  { dx: 55, y: 9.6, tilt: -4 },
  { dx: 89, y: 9.6, tilt: 4 },
  { dx: 122, y: 6.4, tilt: 12 },
] as const;

const TWINKLE_PHASES = ["a", "b", "c", "d"] as const;

const GARLAND_SWAGS = Array.from({ length: SWAG_COUNT }, (_, swagIndex) => {
  const x0 = swagIndex * SWAG_WIDTH;
  const bulbs = SWAG_BULB_SLOTS.map((slot, slotIndex) => {
    const globalIndex = swagIndex * SWAG_BULB_SLOTS.length + slotIndex;
    const palette = BULB_PALETTE[(globalIndex + swagIndex) % BULB_PALETTE.length];
    const phase = TWINKLE_PHASES[(globalIndex * 3 + swagIndex) % TWINKLE_PHASES.length];
    return {
      id: `${swagIndex}-${slotIndex}`,
      x: x0 + slot.dx,
      y: slot.y,
      tilt: slot.tilt,
      palette,
      phase,
    };
  });
  return { swagIndex, x0, bulbs };
});

const TABBAR_SNOW_SPECKS = [
  { id: 1, x: 24, r: 1.15, tier: "far" },
  { id: 2, x: 68, r: 0.95, tier: "far" },
  { id: 3, x: 112, r: 1.25, tier: "far" },
  { id: 4, x: 158, r: 1.05, tier: "mid" },
  { id: 5, x: 196, r: 0.9, tier: "mid" },
  { id: 6, x: 230, r: 1.15, tier: "core" },
  { id: 7, x: 266, r: 1.0, tier: "core" },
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

function FourPointStar({
  cx,
  cy,
  r,
  className,
}: {
  cx: number;
  cy: number;
  r: number;
  className?: string;
}) {
  const inner = r * 0.28;
  return (
    <path
      className={className}
      d={`M${cx} ${cy - r} L${cx + inner} ${cy - inner} L${cx + r} ${cy} L${cx + inner} ${cy + inner} L${cx} ${cy + r} L${cx - inner} ${cy + inner} L${cx - r} ${cy} L${cx - inner} ${cy - inner} Z`}
      fill="#ffd970"
    />
  );
}

/**
 * Full-span string of glowing classic Christmas lights draped inside the open
 * titlebar drag spacer. Purely decorative and clipped to empty header chrome.
 */
export function SeasonalTitlebarDecorations() {
  return (
    <div className="seasonal-titlebar-garland" aria-hidden="true" inert>
      <svg
        className="seasonal-titlebar-garland__svg"
        width={GARLAND_WIDTH}
        height="30"
        viewBox={`0 0 ${GARLAND_WIDTH} 30`}
        focusable="false"
      >
        <defs>
          {BULB_PALETTE.map((bulb) => (
            <radialGradient
              key={bulb.key}
              id={`seasonal-bulb-glow-${bulb.key}`}
              cx="50%"
              cy="50%"
              r="50%"
            >
              <stop offset="0%" stopColor={bulb.glow} stopOpacity="0.62" />
              <stop offset="52%" stopColor={bulb.glow} stopOpacity="0.22" />
              <stop offset="100%" stopColor={bulb.glow} stopOpacity="0" />
            </radialGradient>
          ))}
        </defs>

        {GARLAND_SWAGS.map(({ swagIndex, x0, bulbs }) => (
          <g key={swagIndex}>
            {/* Braided evergreen light cord */}
            <path
              d={`M${x0} 2.5 Q${x0 + SWAG_WIDTH / 2} 17.5 ${x0 + SWAG_WIDTH} 2.5`}
              fill="none"
              stroke="var(--gsm-xmas-wire)"
              strokeWidth="1.35"
              strokeLinecap="round"
            />

            {/* Pine & crimson holly berry tuft pinning each swag crest */}
            {swagIndex > 0 ? (
              <g transform={`translate(${x0} 2.5)`}>
                <path
                  d="M0 0l-7-1.4M0 0l7-1.4M0 0.5l-6.5 3.1M0 0.5l6.5 3.1M0 0.5l-3.2 4.6M0 0.5l3.2 4.6"
                  fill="none"
                  stroke="#2f8553"
                  strokeWidth="1.2"
                  strokeLinecap="round"
                />
                <path
                  d="M0 0l-4.5 1.4M0 0l4.5 1.4"
                  fill="none"
                  stroke="#4eb377"
                  strokeWidth="0.85"
                  strokeLinecap="round"
                />
                <circle cx="-1.3" cy="1.7" r="1.55" fill="#e24141" />
                <circle cx="1.4" cy="2.1" r="1.45" fill="#cc3232" />
                <circle cx="-1.7" cy="1.2" r="0.45" fill="#ffe6e6" />
                <circle cx="1.0" cy="1.6" r="0.42" fill="#ffe6e6" />
              </g>
            ) : null}

            {/* Classic glowing C7 teardrop Christmas bulbs */}
            {bulbs.map((bulb) => (
              <g
                key={bulb.id}
                transform={`translate(${bulb.x} ${bulb.y}) rotate(${bulb.tilt})`}
                className={`seasonal-fairy-bulb seasonal-fairy-bulb--${bulb.phase}`}
              >
                <circle
                  className="seasonal-fairy-bulb__halo"
                  cx="0"
                  cy="6.8"
                  r="9.2"
                  fill={`url(#seasonal-bulb-glow-${bulb.palette.key})`}
                />
                <rect x="-1.6" y="-0.6" width="3.2" height="2.6" rx="0.7" fill="#234f36" />
                <rect x="-1.25" y="1.65" width="2.5" height="0.85" rx="0.3" fill="#9fb5a8" opacity="0.75" />
                <path
                  d="M-1.35 2.3 C-2.85 3.6 -3.1 6.35 -2.0 8.8 C-1.2 10.3 -0.42 11.15 0 11.35 C0.42 11.15 1.2 10.3 2.0 8.8 C3.1 6.35 2.85 3.6 1.35 2.3 Z"
                  fill={bulb.palette.color}
                />
                <ellipse cx="0" cy="6.1" rx="1.1" ry="2.2" fill={bulb.palette.core} opacity="0.52" />
                <path
                  d="M-1.1 4.1 C-1.6 5.15 -1.45 6.35 -0.95 7.25"
                  fill="none"
                  stroke="#ffffff"
                  strokeWidth="0.78"
                  strokeLinecap="round"
                  opacity="0.85"
                />
              </g>
            ))}
          </g>
        ))}
      </svg>
    </div>
  );
}

/**
 * Cozy miniature Christmas scene tucked exclusively into the unused right-hand
 * space of the tab bar. Shrinks cleanly and hides before tabs ever crowd.
 */
export function SeasonalTabBarDecorations() {
  return (
    <div className="seasonal-tabbar-decor" aria-hidden="true" inert>
      <svg
        className="seasonal-tabbar-scene"
        width="288"
        height="34"
        viewBox="0 0 288 34"
        focusable="false"
      >
        <defs>
          <radialGradient id="seasonal-tree-star-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffe066" stopOpacity="0.82" />
            <stop offset="55%" stopColor="#f5be3b" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#f5be3b" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* Soft snowdrifts grounding the scene along the tab bar bottom edge */}
        <path
          d="M12 34 Q58 25 106 29 Q156 24.5 206 28.5 Q246 25 288 28 L288 34 Z"
          fill="var(--gsm-xmas-snow-back)"
        />
        <path
          d="M4 34 Q46 28 92 30.5 Q140 27 188 30 Q236 26.5 288 29.5 L288 34 Z"
          fill="var(--gsm-xmas-snow-front)"
          stroke="var(--gsm-xmas-snow-ridge)"
          strokeWidth="0.8"
        />

        {/* Gentle falling snow specks clipped inside the tab bar sky */}
        <g className="seasonal-tabbar-snow">
          {TABBAR_SNOW_SPECKS.map((speck) => (
            <circle
              key={speck.id}
              className={`seasonal-tabbar-flake seasonal-tabbar-flake--${speck.id} seasonal-tabbar-scene__${speck.tier}`}
              cx={speck.x}
              cy="0"
              r={speck.r}
              fill="var(--gsm-xmas-snow-flake)"
            />
          ))}
        </g>

        {/* Tier 1 (wide): distant pine, candy cane, sapling & sky stars */}
        <g className="seasonal-tabbar-scene__far">
          <FourPointStar cx={34} cy={8} r={2.3} className="seasonal-twinkle seasonal-twinkle--a" />
          <FourPointStar cx={102} cy={6.5} r={1.8} className="seasonal-twinkle seasonal-twinkle--c" />

          {/* Snow-dusted pine tree */}
          <g>
            <rect x="46.8" y="27.2" width="2.4" height="3.2" rx="0.5" fill="#744928" />
            <path d="M48 18.5 Q42 23.5 39.5 27.6 Q48 26.5 56.5 27.6 Q54 23.5 48 18.5 Z" fill="#1e663e" />
            <path d="M48 12 Q43.2 16.8 41.2 21.4 Q48 20.4 54.8 21.4 Q52.8 16.8 48 12 Z" fill="#298050" />
            <path
              d="M48 12 Q46.2 14.3 45.2 15.8 Q46.7 15.1 48 16 Q49.3 15.1 50.8 15.8 Q49.8 14.3 48 12 Z"
              fill="var(--gsm-xmas-snow-front)"
            />
          </g>

          {/* Classic red-and-white striped candy cane */}
          <g transform="translate(80 28) rotate(-12)">
            <path
              d="M0 1.5 V-10.5 A3.5 3.5 0 1 1 7 -10.5 V-9.4"
              fill="none"
              stroke="var(--gsm-xmas-snow-ridge)"
              strokeWidth="4"
              strokeLinecap="round"
            />
            <path
              d="M0 1.5 V-10.5 A3.5 3.5 0 1 1 7 -10.5 V-9.4"
              fill="none"
              stroke="#f6f9fd"
              strokeWidth="2.8"
              strokeLinecap="round"
            />
            <path
              d="M-1.2 -1.2 L1.2 -2.6 M-1.2 -5.2 L1.2 -6.6 M-1.2 -9.1 L1.1 -10.5 M1.5 -13.6 L3.6 -12.3 M5.4 -13.1 L7.6 -11.5"
              fill="none"
              stroke="#e03b3b"
              strokeWidth="1.55"
              strokeLinecap="round"
            />
            {/* Tiny evergreen ribbon bow */}
            <path d="M-2.8 -6.4 L0 -5.4 L2.8 -6.4 L2.2 -4.2 L0 -5.1 L-2.2 -4.2 Z" fill="#2c8f56" />
          </g>

          {/* Small pine sapling */}
          <g>
            <rect x="108.9" y="28" width="2.2" height="2.6" rx="0.4" fill="#744928" />
            <path d="M110 18.5 Q105.5 23.2 103.5 28.4 Q110 27.4 116.5 28.4 Q114.5 23.2 110 18.5 Z" fill="#26794b" />
            <path d="M110 18.5 Q108.6 20.5 107.8 21.8 Q109 21.2 110 21.9 Q111 21.2 112.2 21.8 Q111.4 20.5 110 18.5 Z" fill="var(--gsm-xmas-snow-front)" />
          </g>
        </g>

        {/* Tier 2 (medium+): holly sprig & classic top-hat snowman */}
        <g className="seasonal-tabbar-scene__mid">
          <FourPointStar cx={154} cy={7.5} r={2.1} className="seasonal-twinkle seasonal-twinkle--b" />

          {/* Holly leaves & bright crimson berries */}
          <g transform="translate(146 27)">
            <path d="M0 0 C-3.5 -4.2 -9.2 -4.8 -12.5 -1.4 C-9.8 -0.6 -9.4 1.6 -11.4 3.4 C-7.4 4.2 -2.8 2.8 0 0 Z" fill="#227747" />
            <path d="M0 0 C3.4 -4.5 8.8 -5 12.2 -1.6 C9.6 -0.8 9.2 1.4 11.2 3.2 C7.2 4.1 2.8 2.8 0 0 Z" fill="#2f9158" />
            <path d="M-1 0 L-9.2 -0.6 M1 0 L9 -0.8" fill="none" stroke="#6ed195" strokeWidth="0.65" opacity="0.7" />
            <circle cx="-1.6" cy="-0.4" r="1.95" fill="#e23e3e" />
            <circle cx="1.7" cy="-0.2" r="1.85" fill="#cc3131" />
            <circle cx="0" cy="1.8" r="1.85" fill="#ec4e4e" />
            <circle cx="-2.1" cy="-1.0" r="0.52" fill="#ffe6e6" />
            <circle cx="1.2" cy="-0.8" r="0.48" fill="#ffe6e6" />
            <circle cx="-0.5" cy="1.2" r="0.48" fill="#ffe6e6" />
          </g>

          {/* Cheerful Snowman with red scarf, carrot nose & top hat */}
          <g>
            {/* Stick arms */}
            <path d="M174.6 24.4 L170.5 21.8 M172.1 22.8 L171.6 20.9 M185.4 24.4 L189.4 21.6 M187.8 22.7 L188.6 20.8" fill="none" stroke="#7c5334" strokeWidth="1.05" strokeLinecap="round" />
            {/* Snowballs */}
            <circle cx="180" cy="25.9" r="5.3" fill="var(--gsm-xmas-snow-front)" stroke="var(--gsm-xmas-snow-ridge)" strokeWidth="0.85" />
            <circle cx="180" cy="18.3" r="3.7" fill="var(--gsm-xmas-snow-front)" stroke="var(--gsm-xmas-snow-ridge)" strokeWidth="0.85" />
            {/* Coal buttons */}
            <circle cx="180" cy="24.9" r="0.65" fill="#2c333f" />
            <circle cx="180" cy="27.3" r="0.65" fill="#2c333f" />
            {/* Cozy crimson scarf with golden stripe */}
            <path d="M176.5 21.1 Q180 22.4 183.5 21.1" fill="none" stroke="#df3d3d" strokeWidth="2.1" strokeLinecap="round" />
            <path d="M177.2 21.8 L175.4 26.0 L177.6 26.5 L178.9 22.1 Z" fill="#df3d3d" />
            <path d="M176.2 24.5 L177.8 24.9" stroke="#f5c542" strokeWidth="0.85" strokeLinecap="round" />
            {/* Eyes, rosy cheeks & carrot nose */}
            <circle cx="178.7" cy="17.5" r="0.6" fill="#242a34" />
            <circle cx="181.3" cy="17.5" r="0.6" fill="#242a34" />
            <circle cx="177.6" cy="18.7" r="0.7" fill="#f29292" opacity="0.55" />
            <path d="M180.1 18.2 L183.8 18.8 L180.1 19.5 Z" fill="#f48b24" />
            {/* Classic top hat */}
            <g transform="translate(180 14.8) rotate(-7)">
              <rect x="-4.5" y="-0.6" width="9" height="1.35" rx="0.65" fill="#282e38" stroke="#5c677a" strokeWidth="0.35" />
              <rect x="-2.9" y="-4.7" width="5.8" height="4.2" rx="0.65" fill="#282e38" stroke="#5c677a" strokeWidth="0.35" />
              <rect x="-2.8" y="-1.7" width="5.6" height="1.1" fill="#df3d3d" />
            </g>
          </g>
        </g>

        {/* Tier 3 (core): hero decorated Christmas tree, gifts & framing pines */}
        <g className="seasonal-tabbar-scene__core">
          <FourPointStar cx={216} cy={7} r={2.1} className="seasonal-twinkle seasonal-twinkle--d" />
          <FourPointStar cx={273} cy={8} r={1.9} className="seasonal-twinkle seasonal-twinkle--a" />

          {/* Companion pine to the left of the hero tree */}
          <g>
            <rect x="219.9" y="27.8" width="2.2" height="2.8" rx="0.4" fill="#744928" />
            <path d="M221 15.2 Q216 20.6 213.8 28.2 Q221 27.1 228.2 28.2 Q226 20.6 221 15.2 Z" fill="#1d623b" />
            <path d="M221 15.2 Q219.4 17.6 218.5 19.1 Q219.8 18.4 221 19.2 Q222.2 18.4 223.5 19.1 Q222.6 17.6 221 15.2 Z" fill="var(--gsm-xmas-snow-front)" />
          </g>

          {/* Right-edge framing mini pine */}
          <g>
            <rect x="273.9" y="28.2" width="2.2" height="2.4" rx="0.4" fill="#744928" />
            <path d="M275 17.5 Q270.6 22.4 268.6 28.6 Q275 27.6 281.4 28.6 Q279.4 22.4 275 17.5 Z" fill="#216e43" />
            <path d="M275 17.5 Q273.6 19.6 272.8 20.9 Q274 20.3 275 21 Q276 20.3 277.2 20.9 Q276.4 19.6 275 17.5 Z" fill="var(--gsm-xmas-snow-front)" />
          </g>

          {/* Hero decorated Christmas tree */}
          <g>
            <rect x="247.1" y="27.6" width="3.8" height="3.6" rx="0.6" fill="#7b4c28" />
            {/* Three sculpted evergreen tiers */}
            <path d="M249 19.2 Q240.2 23.4 235.6 28.4 Q249 27.1 262.4 28.4 Q257.8 23.4 249 19.2 Z" fill="#1c693e" />
            <path d="M249 13 Q242 17.4 238.4 22.2 Q249 21.0 259.6 22.2 Q256 17.4 249 13 Z" fill="#24804c" />
            <path d="M249 7.2 Q244 11.4 241.6 15.6 Q249 14.5 256.4 15.6 Q254 11.4 249 7.2 Z" fill="#2f985c" />
            {/* Golden tinsel garland */}
            <path
              d="M243.4 13.8 Q249 15.9 254.6 13.6 M239.8 20.4 Q249 23.1 258.2 20.1 M237.4 26.2 Q249 28.2 260.4 25.9"
              fill="none"
              stroke="#f5ca54"
              strokeWidth="0.95"
              strokeLinecap="round"
              opacity="0.88"
            />
            {/* Glowing miniature tree ornaments */}
            <circle cx="246.2" cy="12.2" r="1.2" fill="#f04646" className="seasonal-twinkle seasonal-twinkle--a" />
            <circle cx="252.2" cy="14.1" r="1.15" fill="#ffd04c" className="seasonal-twinkle seasonal-twinkle--c" />
            <circle cx="243.2" cy="19.3" r="1.25" fill="#4ec3fa" className="seasonal-twinkle seasonal-twinkle--b" />
            <circle cx="250.2" cy="18.8" r="1.25" fill="#f04646" className="seasonal-twinkle seasonal-twinkle--d" />
            <circle cx="255.2" cy="20.4" r="1.15" fill="#ffd04c" className="seasonal-twinkle seasonal-twinkle--a" />
            <circle cx="241.5" cy="25.6" r="1.25" fill="#ffd04c" className="seasonal-twinkle seasonal-twinkle--c" />
            <circle cx="248.2" cy="25.2" r="1.3" fill="#4ec3fa" className="seasonal-twinkle seasonal-twinkle--b" />
            <circle cx="255.6" cy="25.8" r="1.25" fill="#f04646" className="seasonal-twinkle seasonal-twinkle--d" />
            {/* Glowing 5-point golden star topper */}
            <g className="seasonal-tree-star">
              <circle cx="249" cy="5.4" r="5.4" fill="url(#seasonal-tree-star-glow)" />
              <path
                d="M249 1.6 L250.1 4.1 L252.8 4.4 L250.8 6.1 L251.4 8.7 L249 7.3 L246.6 8.7 L247.2 6.1 L245.2 4.4 L247.9 4.1 Z"
                fill="#ffd24c"
                stroke="#c98e16"
                strokeWidth="0.45"
                strokeLinejoin="round"
              />
            </g>
          </g>

          {/* Wrapped Christmas presents beneath the tree */}
          <g>
            {/* Crimson gift with golden ribbon */}
            <rect x="232.6" y="26.1" width="7.4" height="5.3" rx="0.8" fill="#df3d3d" />
            <rect x="235.7" y="26.1" width="1.2" height="5.3" fill="#f7ca4d" />
            <rect x="232.6" y="28.2" width="7.4" height="1.1" fill="#f7ca4d" />
            <path d="M236.3 26.1 C234.8 24.4 233.6 25.4 235.5 26.1 M236.3 26.1 C237.8 24.4 239 25.4 237.1 26.1" fill="none" stroke="#f7ca4d" strokeWidth="0.95" strokeLinecap="round" />

            {/* Evergreen gift with crimson ribbon */}
            <rect x="258.2" y="25.3" width="8.0" height="6.1" rx="0.8" fill="#28995b" />
            <rect x="261.6" y="25.3" width="1.25" height="6.1" fill="#eb4b4b" />
            <rect x="258.2" y="27.8" width="8.0" height="1.15" fill="#eb4b4b" />
            <path d="M262.2 25.3 C260.6 23.6 259.4 24.6 261.4 25.3 M262.2 25.3 C263.8 23.6 265 24.6 263 25.3" fill="none" stroke="#eb4b4b" strokeWidth="0.95" strokeLinecap="round" />
          </g>
        </g>
      </svg>
    </div>
  );
}

/** Small, non-intrusive workspace-corner details for Halloween (Christmas lives strictly in header chrome). */
export function SeasonalDecorations() {
  return (
    <div className="seasonal-cobwebs" aria-hidden="true" inert>
      <Cobweb className="seasonal-cobweb seasonal-cobweb--top" />
      <Cobweb className="seasonal-cobweb seasonal-cobweb--bottom" />
    </div>
  );
}
