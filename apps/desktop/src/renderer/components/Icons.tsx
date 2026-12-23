import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 16, children, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export const FilesIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 4.2A1.2 1.2 0 0 1 3.7 3h2.5l1.3 1.5h4.8a1.2 1.2 0 0 1 1.2 1.2v6.1a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V4.2Z" />
  </Icon>
);

export const FileIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 1.8h5l3 3v9.4H4V1.8Z" />
    <path d="M9 1.8v3h3" />
  </Icon>
);

export const FolderIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M1.8 3.4h4l1.3 1.5h7.1v7.7H1.8V3.4Z" />
  </Icon>
);

export const ChevronRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m6 3.5 4.5 4.5L6 12.5" />
  </Icon>
);

export const ChevronDownIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m3.5 6 4.5 4.5L12.5 6" />
  </Icon>
);

export const HistoryIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9L2.5 5.6" />
    <path d="M2.5 2.6v3h3" />
    <path d="M8 4.8V8l2.2 1.4" />
  </Icon>
);

export const BoxIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 1.6 13.6 4.7v6.6L8 14.4 2.4 11.3V4.7L8 1.6Z" />
    <path d="M2.4 4.7 8 7.8l5.6-3.1" />
    <path d="M8 7.8v6.6" />
  </Icon>
);

export const PlusIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 3v10M3 8h10" />
  </Icon>
);

export const CloseIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m3.5 3.5 9 9M12.5 3.5l-9 9" />
  </Icon>
);

export const SaveIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 2.5h8.6l2.4 2.4v8.6h-11v-11Z" />
    <path d="M5 2.5V6h5V2.5M5 13.5V9.2h6v4.3" />
  </Icon>
);

export const RefreshIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13.3 6.2A5.6 5.6 0 0 0 3.2 4.6L2.5 5.5M2.7 9.8a5.6 5.6 0 0 0 10.1 1.6l.7-.9" />
    <path d="M2.5 2.7v2.8h2.8M13.5 13.3v-2.8h-2.8" />
  </Icon>
);

export const ShieldIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 1.6 13 3.5v4.2c0 3.1-2 5.5-5 6.7-3-1.2-5-3.6-5-6.7V3.5L8 1.6Z" />
    <path d="m5.7 7.9 1.6 1.6 3-3.2" />
  </Icon>
);

export const SunIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="2.8" />
    <path d="M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M12.6 3.4l-1 1M4.4 11.6l-1 1" />
  </Icon>
);

export const MoonIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13.2 9.8A5.6 5.6 0 0 1 6.2 2.8 5.6 5.6 0 1 0 13.2 9.8Z" />
  </Icon>
);

export const AlertIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 2.2 14 13H2L8 2.2Z" />
    <path d="M8 6v3.3M8 11.3v.2" />
  </Icon>
);

export const CheckIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m3 8.4 3.2 3.2L13.2 4.5" />
  </Icon>
);

export const CopyIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="5.5" y="5.5" width="8" height="8" rx="1" />
    <path d="M10.5 5.5v-3h-8v8h3" />
  </Icon>
);

export const UploadIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 10.5V2.4M5 5.3l3-3 3 3" />
    <path d="M2.5 10.5v3h11v-3" />
  </Icon>
);

export const TrashIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.8 4.3h10.4M6 4.3V2.8h4v1.5M4 4.3l.6 9h6.8l.6-9M6.6 6.7v4M9.4 6.7v4" />
  </Icon>
);

export const LinkIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6.6 9.4a2.8 2.8 0 0 0 4 0l2-2a2.8 2.8 0 0 0-4-4l-1 1" />
    <path d="M9.4 6.6a2.8 2.8 0 0 0-4 0l-2 2a2.8 2.8 0 0 0 4 4l1-1" />
  </Icon>
);

export const SparkIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 1.8 9.5 6.5 14.2 8 9.5 9.5 8 14.2 6.5 9.5 1.8 8 6.5 6.5 8 1.8Z" />
  </Icon>
);

export const CodeIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="m5.4 4.4-3.6 3.6 3.6 3.6M10.6 4.4l3.6 3.6-3.6 3.6M9 2.8 7 13.2" />
  </Icon>
);

export const DiffIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.2 2.5v11M11.8 2.5v11M2.2 5.2h4M9.8 10.8h4M11.8 2.5c0 2.4-1.2 3.2-2.6 4.2M4.2 13.5c0-2.4 1.2-3.2 2.6-4.2" />
  </Icon>
);

export const FolderOpenIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M1.8 3.6h4.1l1.3 1.5h6.4v2.1H4.4L1.8 12.8V3.6Z" />
    <path d="M4.2 7.2h10L12.4 13H1.6l2.6-5.8Z" />
  </Icon>
);

export const InfoIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="6" />
    <path d="M8 7.2v3.6M8 5v.2" />
  </Icon>
);

export const PlayIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 3l5 4-5 4Z" />
  </Icon>
);

export const StopIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="4" y="4" width="8" height="8" rx="1" />
  </Icon>
);

export const SearchIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="7" />
    <path d="m12 12 3 3" />
  </Icon>
);

export const SearchIconSmall = (p: IconProps) => (
  <Icon {...p} size={12}>
    <circle cx="6" cy="6" r="5" />
    <path d="m9 9 2 2" />
  </Icon>
);
