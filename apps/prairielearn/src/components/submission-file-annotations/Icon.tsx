import clsx from 'clsx';

export function Icon({
  name,
  size = 16,
  className = '',
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  return (
    <i
      aria-hidden="true"
      className={clsx('bi', `bi-${name}`, 'd-inline-block flex-shrink-0', className)}
      style={{ fontSize: size, lineHeight: 1 }}
    />
  );
}
