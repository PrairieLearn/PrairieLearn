import type { ReactNode } from 'react';
import Button from 'react-bootstrap/Button';
import ButtonToolbar from 'react-bootstrap/ButtonToolbar';

import { ColorPicker, INK_COLORS } from '../ColorPicker.js';
import { Icon } from '../Icon.js';

interface PassageTools {
  tool: 'comment' | 'highlight';
  highlightColor: string;
}

export const DEFAULT_PASSAGE_TOOLS: PassageTools = {
  tool: 'comment',
  highlightColor: INK_COLORS.Gold,
};

const tools = [
  { id: 'comment', label: 'Comment', icon: 'chat-left-text' },
  { id: 'highlight', label: 'Highlight', icon: 'highlighter' },
] as const;

export function PassageToolbar({
  sidebarToggle,
  children,
  value,
  onChange,
}: {
  sidebarToggle: ReactNode;
  children: ReactNode;
  value: PassageTools;
  onChange: (tools: PassageTools) => void;
}) {
  return (
    <ButtonToolbar
      className="passage-toolbar bg-body-tertiary border rounded mb-3"
      aria-label="Text annotation tools"
    >
      {sidebarToggle}
      <div className="d-flex flex-wrap gap-1">
        {tools.map(({ id, label, icon }) => (
          <Button
            key={id}
            size="sm"
            variant={value.tool === id ? 'primary' : 'outline-secondary'}
            aria-label={label}
            aria-pressed={value.tool === id}
            title={label}
            onClick={() => onChange({ ...value, tool: id })}
          >
            <Icon name={icon} size={14} />
            <span>{label}</span>
          </Button>
        ))}
        <ColorPicker
          label="Highlight color"
          color={value.highlightColor}
          onChange={(highlightColor) => onChange({ tool: 'highlight', highlightColor })}
        />
      </div>
      {children}
    </ButtonToolbar>
  );
}
