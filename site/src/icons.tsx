// WatchSync's own icons (desktop/src/components/Icons.tsx), with the
// strike-through drawn in and out instead of swapped.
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

const Strike = ({ off }: { off: boolean }) => <path className="strike" data-off={off || undefined} d="M2.5 2.5l11 11" pathLength={1} />;

export const Mark = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4 5.6c0-1 1-1.6 1.9-1.1l8.4 5.1c.8.5.8 1.7 0 2.2l-8.4 5.1C5 17.4 4 16.8 4 15.8z" fill="currentColor" opacity="0.35" />
    <path d="M9 5.6c0-1 1-1.6 1.9-1.1l8.4 5.1c.8.5.8 1.7 0 2.2l-8.4 5.1c-.9.5-1.9-.1-1.9-1.1z" fill="currentColor" />
  </svg>
);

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

export function Skip10({ back }: { back?: boolean }) {
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
      <g transform={back ? undefined : "translate(22 0) scale(-1 1)"}>
        <path d="M6 5.8A7 7 0 1 1 4 11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <path d="M6.4 2.6 6 5.8l3.2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <text x="11" y="14" textAnchor="middle" fontSize="6.5" fontWeight="600" fill="currentColor">
        10
      </text>
    </svg>
  );
}

export const MicIcon = ({ off = false }: { off?: boolean }) => (
  <svg {...base}>
    <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.25" />
    <Strike off={off} />
  </svg>
);

export const CamIcon = ({ off = false }: { off?: boolean }) => (
  <svg {...base}>
    <rect x="1.75" y="4" width="8.5" height="8" rx="1.75" />
    <path d="M10.25 7l4-2.25v6.5l-4-2.25" />
    <Strike off={off} />
  </svg>
);

export const ShareScreenIcon = () => (
  <svg {...base}>
    <rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5" />
    <path d="M5.5 13.75h5M8 11v2.75M8 9V5M6.25 6.5L8 4.75l1.75 1.75" />
  </svg>
);

export const GridIcon = () => (
  <svg {...base}>
    <rect x="2" y="2" width="5" height="5" rx="1" />
    <rect x="9" y="2" width="5" height="5" rx="1" />
    <rect x="2" y="9" width="5" height="5" rx="1" />
    <rect x="9" y="9" width="5" height="5" rx="1" />
  </svg>
);

export const GearIcon = () => (
  <svg {...base}>
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6" />
  </svg>
);

export const ExpandIcon = () => (
  <svg {...base}>
    <path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9" />
  </svg>
);

export const CollapseIcon = () => (
  <svg {...base}>
    <path d="M13.5 6.5h-4v-4M9.5 6.5l4.5-4.5M2.5 9.5h4v4M6.5 9.5L2 14" />
  </svg>
);

export const CopyIcon = () => (
  <svg {...base}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
    <path d="M10.5 3.2V3a1 1 0 0 0-1-1H3.5a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h.2" />
  </svg>
);
