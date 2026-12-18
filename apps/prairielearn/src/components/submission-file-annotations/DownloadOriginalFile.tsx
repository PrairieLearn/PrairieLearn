import { Icon } from './Icon.js';

export interface OriginalFile {
  url: string;
  fileName: string;
}

export function DownloadOriginalFile({ url, fileName }: OriginalFile) {
  return (
    <a
      className="btn btn-sm btn-outline-secondary border-0 d-inline-flex align-items-center"
      href={url}
      download={fileName}
      title="Download original file"
      aria-label="Download original file"
    >
      <Icon name="download" size={20} />
    </a>
  );
}
