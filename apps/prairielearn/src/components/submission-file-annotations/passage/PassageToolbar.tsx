import type { ReactNode } from 'react';
import Button from 'react-bootstrap/Button';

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
  label: toolbarLabel,
  sidebarToggle,
  value,
  onChange,
}: {
  label: string;
  sidebarToggle: ReactNode;
  value: PassageTools;
  onChange: (tools: PassageTools) => void;
}) {
  return (
    <div
      className="passage-toolbar d-flex flex-wrap gap-1 mt-2"
      role="toolbar"
      aria-label={toolbarLabel}
    >
      {sidebarToggle}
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
  );
}
