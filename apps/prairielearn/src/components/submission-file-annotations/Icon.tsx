import clsx from 'clsx';
import type { ComponentProps } from 'react';
import Button from 'react-bootstrap/Button';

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

export function IconButton({
  icon,
  label,
  size,
  ...props
}: Pick<ComponentProps<typeof Button>, 'disabled' | 'onClick' | 'title'> & {
  icon: string;
  label: string;
  size?: number;
}) {
  return (
    <Button
      {...props}
      type="button"
      size="sm"
      variant="outline-secondary"
      className="border-0 icon-button"
      aria-label={label}
    >
      <Icon name={icon} size={size} />
    </Button>
  );
}
