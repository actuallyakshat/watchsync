// Line icons on a 16px grid, drawn for WatchSync. They follow currentColor.
const base = {
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

/** Two play triangles, one behind the other: the WatchSync mark. */
export function Mark({ size = 20 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 5.6c0-1 1-1.6 1.9-1.1l8.4 5.1c.8.5.8 1.7 0 2.2l-8.4 5.1C5 17.4 4 16.8 4 15.8z" fill="currentColor" opacity="0.35" />
      <path d="M9 5.6c0-1 1-1.6 1.9-1.1l8.4 5.1c.8.5.8 1.7 0 2.2l-8.4 5.1c-.9.5-1.9-.1-1.9-1.1z" fill="currentColor" />
    </svg>
  );
}

export const PlayIcon = () => (
  <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
    <path d="M5.5 3.8c0-.8.9-1.3 1.6-.9l7.6 4.6c.7.4.7 1.4 0 1.8l-7.6 4.6c-.7.4-1.6-.1-1.6-.9z" fill="currentColor" />
  </svg>
);

export const PauseIcon = () => (
  <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
    <rect x="4.5" y="3.5" width="3" height="11" rx="1" fill="currentColor" />
    <rect x="10.5" y="3.5" width="3" height="11" rx="1" fill="currentColor" />
  </svg>
);

/** Circular arrow with "10", backwards or forwards. */
export function Skip10({ back }: { back?: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
      <g transform={back ? undefined : "translate(22 0) scale(-1 1)"}>
        <path d="M6 5.8A7 7 0 1 1 4 11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M6.4 2.6 6 5.8l3.2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <text x="11" y="14" textAnchor="middle" fontSize="6.5" fontWeight="600" fill="currentColor" fontFamily="Geist Variable, system-ui">
        10
      </text>
    </svg>
  );
}

export const CopyIcon = () => (
  <svg {...base}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
    <path d="M10.5 3.2V3a1 1 0 0 0-1-1H3.5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.2" />
  </svg>
);

export const CheckIcon = () => (
  <svg {...base}>
    <path d="m3.5 8.5 3 3 6-7" />
  </svg>
);

export const ArrowUpIcon = () => (
  <svg {...base}>
    <path d="M8 13V3.5M4 7.5l4-4 4 4" />
  </svg>
);

export const GearIcon = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="2" />
    <path d="M6.75 3.47L6.93 1.79L9.07 1.79L9.25 3.47L10.32 3.91L11.64 2.86L13.14 4.36L12.09 5.68L12.53 6.75L14.21 6.93L14.21 9.07L12.53 9.25L12.09 10.32L13.14 11.64L11.64 13.14L10.32 12.09L9.25 12.53L9.07 14.21L6.93 14.21L6.75 12.53L5.68 12.09L4.36 13.14L2.86 11.64L3.91 10.32L3.47 9.25L1.79 9.07L1.79 6.93L3.47 6.75L3.91 5.68L2.86 4.36L4.36 2.86L5.68 3.91z" />
  </svg>
);

/** A cross: dismiss. */
export const CloseIcon = () => (
  <svg {...base}>
    <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
  </svg>
);

const EYE = "M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8z";

export const EyeIcon = () => (
  <svg {...base}>
    <path d={EYE} />
    <circle cx="8" cy="8" r="1.9" />
  </svg>
);

/** An eye struck through: hide. */
export const EyeOffIcon = () => (
  <svg {...base}>
    <path d={EYE} />
    <circle cx="8" cy="8" r="1.9" />
    <path d="M2.5 2.5l11 11" />
  </svg>
);

export const BackIcon = () => (
  <svg {...base}>
    <path d="M10 3.5 5.5 8l4.5 4.5" />
  </svg>
);

export const LeaveIcon = () => (
  <svg {...base}>
    <path d="M9.5 3H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h5.5M7 8h6.5M11 5.5 13.5 8 11 10.5" />
  </svg>
);

export const FilmIcon = () => (
  <svg {...base}>
    <rect x="2.5" y="3" width="11" height="10" rx="1.6" />
    <path d="M5.5 3v10M10.5 3v10M2.5 6h3M2.5 10h3M10.5 6h3M10.5 10h3" />
  </svg>
);

/** Microphone; struck through when off. */
export function MicIcon({ off }: { off?: boolean }) {
  return (
    <svg {...base}>
      <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" />
      <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.25" />
      {off && <path d="M2.5 2.5l11 11" />}
    </svg>
  );
}

/** Video camera; struck through when off. */
export function CamIcon({ off }: { off?: boolean }) {
  return (
    <svg {...base}>
      <rect x="1.75" y="4" width="8.5" height="8" rx="1.75" />
      <path d="M10.25 7l4-2.25v6.5l-4-2.25" />
      {off && <path d="M2.5 2.5l11 11" />}
    </svg>
  );
}

/** A display with an arrow coming out: share your screen. */
export const ShareScreenIcon = () => (
  <svg {...base}>
    <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5" />
    <path d="M5.5 13.75h5M8 11v2.75M8 9V5M6.25 6.5L8 4.75l1.75 1.75" />
  </svg>
);

/** A display with a cross: stop sharing. */
export const StopShareIcon = () => (
  <svg {...base}>
    <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5" />
    <path d="M5.5 13.75h5M8 11v2.75M6.25 5l3.5 3.5M9.75 5l-3.5 3.5" />
  </svg>
);

/** Four tiles. */
export const GridIcon = () => (
  <svg {...base}>
    <rect x="2" y="2" width="5" height="5" rx="1" />
    <rect x="9" y="2" width="5" height="5" rx="1" />
    <rect x="2" y="9" width="5" height="5" rx="1" />
    <rect x="9" y="9" width="5" height="5" rx="1" />
  </svg>
);

/** One big tile with a small one: the speaker view. */
export const SpeakerIcon = () => (
  <svg {...base}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
    <rect x="9.25" y="9" width="3.5" height="2.75" rx=".5" />
  </svg>
);

/** You, in a small corner frame. */
export const SelfIcon = () => (
  <svg {...base}>
    <circle cx="8" cy="6" r="2.5" />
    <path d="M3.5 13.5c.8-2.2 2.5-3.25 4.5-3.25s3.7 1.05 4.5 3.25" />
  </svg>
);

/** Arrows apart: make bigger. */
export const ExpandIcon = () => (
  <svg {...base}>
    <path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9" />
  </svg>
);

/** Arrows together: shrink to the strip. */
export const CollapseIcon = () => (
  <svg {...base}>
    <path d="M13.5 6.5h-4v-4M9.5 6.5l4.5-4.5M2.5 9.5h4v4M6.5 9.5L2 14" />
  </svg>
);

/** A pin: keep this person in view. */
export const PinIcon = () => (
  <svg {...base}>
    <path d="M6 2.5h4M7 2.5v3.75L4.5 9h7L9 6.25V2.5M8 9v4.5" />
  </svg>
);

/** Headphones. */
export const HeadphonesIcon = () => (
  <svg {...base}>
    <path d="M2.5 11V8.5a5.5 5.5 0 0 1 11 0V11" />
    <rect x="2" y="9.5" width="3" height="4.5" rx="1" />
    <rect x="11" y="9.5" width="3" height="4.5" rx="1" />
  </svg>
);

/** A speaker with a cross: no sound. */
export const MutedIcon = () => (
  <svg {...base}>
    <path d="M2.5 6h2.25L8 3.25v9.5L4.75 10H2.5z" />
    <path d="M10.5 6l3.5 4M14 6l-3.5 4" />
  </svg>
);

/** A speaker with sound waves. */
export const VolumeIcon = () => (
  <svg {...base}>
    <path d="M2.5 6h2.25L8 3.25v9.5L4.75 10H2.5z" />
    <path d="M10.5 5.75a3 3 0 0 1 0 4.5M12.25 4a5.5 5.5 0 0 1 0 8" />
  </svg>
);
