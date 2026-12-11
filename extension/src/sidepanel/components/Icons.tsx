/**
 * Locally bundled Material Symbols Rounded SVG icon components.
 * Zero external CDN requests (strict MV3 CSP compliance).
 */

import type { ReactElement } from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

function SvgIcon({
  size = 18,
  className,
  children,
}: IconProps & { children: ReactElement | ReactElement[] }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
      style={{ flexShrink: 0 }}
    >
      {children}
    </svg>
  );
}

export function LiveVoiceIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M7 9a1 1 0 0 1 1 1v4a1 1 0 1 1-2 0v-4a1 1 0 0 1 1-1zm5-4a1 1 0 0 1 1 1v12a1 1 0 1 1-2 0V6a1 1 0 0 1 1-1zm5 4a1 1 0 0 1 1 1v4a1 1 0 1 1-2 0v-4a1 1 0 0 1 1-1zM3 11a1 1 0 0 1 1 1 1 1 0 1 1-2 0 1 1 0 0 1 1-1zm18 0a1 1 0 0 1 1 1 1 1 0 1 1-2 0 1 1 0 0 1 1-1z" />
    </SvgIcon>
  );
}

export function SparklesIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M12 2l2.1 6.2L20 10.3l-5.9 2.1L12 18.6l-2.1-6.2L4 10.3l5.9-2.1L12 2zm7 13l1.1 3.2L23 19.3l-2.9 1.1L19 23.6l-1.1-3.2L15 19.3l2.9-1.1L19 15z" />
    </SvgIcon>
  );
}

export function MicIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3zm5-3a1 1 0 1 1 2 0 7 7 0 0 1-6 6.93V21h2a1 1 0 1 1 0 2H9a1 1 0 1 1 0-2h2v-3.07A7 7 0 0 1 5 11a1 1 0 1 1 2 0 5 5 0 0 0 10 0z" />
    </SvgIcon>
  );
}

export function MicOffIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M19 11a1 1 0 1 0-2 0c0 .9-.24 1.74-.66 2.47l1.48 1.48A6.94 6.94 0 0 0 19 11zM15 11.17V6a3 3 0 0 0-5.88-.84l5.88 5.88V11.17zM4.27 3L3 4.27l6 6V11a3 3 0 0 0 4.92 2.31l1.46 1.46A4.96 4.96 0 0 1 12 16a5 5 0 0 1-5-5 1 1 0 1 0-2 0 7 7 0 0 0 6 6.93V21H9a1 1 0 1 0 0 2h6a1 1 0 1 0 0-2h-2v-3.07c.9-.13 1.74-.43 2.5-.86l4.23 4.23L21 20.03 4.27 3z" />
    </SvgIcon>
  );
}

export function StopCircleIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm3 13H9V9h6z" />
    </SvgIcon>
  );
}

export function UploadAudioIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M11 16V7.85l-2.6 2.6L7 9l5-5 5 5-1.4 1.45-2.6-2.6V16h-2zm-5 4a2 2 0 0 1-2-2v-3h2v3h12v-3h2v3a2 2 0 0 1-2 2H6z" />
    </SvgIcon>
  );
}

export function LightModeIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M12 7a5 5 0 1 0 5 5 5 5 0 0 0-5-5zm0-5a1 1 0 0 1 1 1v2a1 1 0 1 1-2 0V3a1 1 0 0 1 1-1zm0 16a1 1 0 0 1 1 1v2a1 1 0 1 1-2 0v-2a1 1 0 0 1 1-1zm9-7a1 1 0 0 1 0 2h-2a1 1 0 1 1 0-2h2zM5 11a1 1 0 0 1 0 2H3a1 1 0 1 1 0-2h2zm13.36-5.36a1 1 0 0 1 0 1.41l-1.41 1.41a1 1 0 1 1-1.41-1.41l1.41-1.41a1 1 0 0 1 1.41 0zM8.46 15.54a1 1 0 0 1 0 1.41l-1.41 1.41a1 1 0 1 1-1.41-1.41l1.41-1.41a1 1 0 0 1 1.41 0zm9.9 2.82a1 1 0 0 1-1.41 0l-1.41-1.41a1 1 0 1 1 1.41-1.41l1.41 1.41a1 1 0 0 1 0 1.41zM8.46 8.46a1 1 0 0 1-1.41 0L5.64 7.05a1 1 0 1 1 1.41-1.41l1.41 1.41a1 1 0 0 1 0 1.41z" />
    </SvgIcon>
  );
}

export function DarkModeIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M12.1 3a9 9 0 1 0 8.9 10.6 7 7 0 0 1-8.9-10.6z" />
    </SvgIcon>
  );
}

export function ChevronDownIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z" />
    </SvgIcon>
  );
}

export function ChevronUpIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6 1.41 1.41z" />
    </SvgIcon>
  );
}

export function TuneIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z" />
    </SvgIcon>
  );
}

export function AddIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z" />
    </SvgIcon>
  );
}

export function CloseIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12 5.7 16.89a1 1 0 1 0 1.41 1.41L12 13.41l4.89 4.89a1 1 0 0 0 1.41-1.41L13.41 12l4.89-4.89a1 1 0 0 0 0-1.4z" />
    </SvgIcon>
  );
}

export function TranscriptIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M4 5h16v2H4V5zm0 4h16v2H4V9zm0 4h11v2H4v-2zm0 4h8v2H4v-2z" />
    </SvgIcon>
  );
}

export function ChecklistIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M22 7h-9v2h9V7zm0 8h-9v2h9v-2zM5.54 11L2 7.46l1.41-1.41 2.12 2.12 4.24-4.24 1.41 1.41L5.54 11zm0 8L2 15.46l1.41-1.41 2.12 2.12 4.24-4.24 1.41 1.41L5.54 19z" />
    </SvgIcon>
  );
}

export function ChatIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2zm-2 10H6v-2h12v2zm0-3H6V7h12v2z" />
    </SvgIcon>
  );
}

export function RefreshIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.75 10h-2.09A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
    </SvgIcon>
  );
}

export function CopyIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2zm0 16H8V7h11v14z" />
    </SvgIcon>
  );
}

export function MailIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z" />
    </SvgIcon>
  );
}

export function DownloadIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M5 20h14v-2H5v2zm7-18v10.17l3.59-3.58L17 10l-5 5-5-5 1.41-1.41L11 12.17V2h1z" />
    </SvgIcon>
  );
}

export function SendIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2 .01 7z" />
    </SvgIcon>
  );
}

export function CheckCircleIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z" />
    </SvgIcon>
  );
}

export function HelpOutlineIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M11 18h2v-2h-2v2zm1-16a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm0-14a4 4 0 0 0-4 4h2a2 2 0 0 1 4 0c0 2-3 1.75-3 5h2c0-2.25 3-2.5 3-5a4 4 0 0 0-4-4z" />
    </SvgIcon>
  );
}

export function OverlapIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M9 13c2.67 0 8 1.34 8 4v3H1v-3c0-2.66 5.33-4 8-4zm0-2a4 4 0 1 1 0-8 4 4 0 0 1 0 8zm7.76-4.18a5.98 5.98 0 0 1 0 6.36l1.55 1.15a7.95 7.95 0 0 0 0-8.66l-1.55 1.15zm2.95-2.2a9.95 9.95 0 0 1 0 10.76l1.53 1.14a11.95 11.95 0 0 0 0-13.04l-1.53 1.14z" />
    </SvgIcon>
  );
}

export function LockIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M18 8h-1V6a5 5 0 0 0-10 0v2H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2zm-6 9a2 2 0 1 1 2-2 2 2 0 0 1-2 2zm3.1-9H8.9V6a3.1 3.1 0 0 1 6.2 0z" />
    </SvgIcon>
  );
}

export function LayoutSidebarIcon(props: IconProps): ReactElement {
  return (
    <SvgIcon {...props}>
      <path d="M4 5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2H4zm0 2h10v10H4V7zm12 0h4v3h-4V7zm0 5h4v5h-4v-5z" />
    </SvgIcon>
  );
}
