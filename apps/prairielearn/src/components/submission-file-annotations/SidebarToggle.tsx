import Button from 'react-bootstrap/Button';

import { Icon } from './Icon.js';

export function SidebarToggle({
  name,
  expanded,
  onToggle,
}: {
  name: string;
  expanded: boolean;
  onToggle: () => void;
}) {
  const label = `${expanded ? 'Hide' : 'Show'} ${name} sidebar`;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline-secondary"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <Icon name={expanded ? 'layout-sidebar-inset' : 'layout-sidebar'} size={20} />
    </Button>
  );
}
