import clsx from 'clsx';

export function GuestBadge({ className }: { className?: string }) {
  return (
    <span
      className={clsx(
        'badge text-bg-info d-inline-flex align-items-center gap-1 text-nowrap',
        className,
      )}
    >
      <i className="bi bi-person-badge" aria-hidden="true" />
      Guest
    </span>
  );
}
