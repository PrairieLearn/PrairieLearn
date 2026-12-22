import clsx from 'clsx';

import { Icon } from './Icon.js';

export interface OriginalFile {
  url: string;
  fileName: string;
}

export function DownloadOriginalFile({
  url,
  fileName,
  compact,
}: OriginalFile & { compact?: boolean }) {
  const label = compact ? `Download original ${fileName}` : 'Download original file';
  return (
    <a
      className={clsx(
        'btn btn-sm btn-outline-secondary border-0 d-inline-flex align-items-center',
        compact && 'p-1 position-relative z-2',
      )}
      href={url}
      download={fileName}
      title={label}
      aria-label={label}
    >
      <Icon name="download" size={compact ? 14 : 20} />
    </a>
  );
}
