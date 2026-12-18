import clsx from 'clsx';
import type { CSSProperties } from 'react';

import { Icon } from './Icon.js';
import { ToolbarPopover } from './ToolbarPopover.js';

export const INK_COLORS = {
  Red: '#d33e43',
  Blue: '#2563eb',
  Green: '#20805a',
  Purple: '#8b4cc4',
  Gold: '#e0a318',
  Charcoal: '#243449',
};

export function ColorPicker({
  label,
  color,
  onChange,
}: {
  label: string;
  color: string;
  onChange: (color: string) => void;
}) {
  return (
    <ToolbarPopover
      label={label}
      icon={
        <span className="d-flex" style={{ color }}>
          <Icon name="circle-fill" size={20} />
        </span>
      }
    >
      {(close) => (
        <div className="color-options d-flex flex-wrap">
          {Object.entries(INK_COLORS).map(([name, swatch]) => (
            <button
              key={swatch}
              type="button"
              aria-label={name}
              title={name}
              aria-pressed={color === swatch}
              className={clsx('color-swatch rounded-circle d-grid text-white p-0', {
                chosen: color === swatch,
              })}
              style={{ '--swatch': swatch } as CSSProperties}
              onClick={() => {
                onChange(swatch);
                close();
              }}
            >
              {color === swatch && <Icon name="check-lg" size={16} />}
            </button>
          ))}
        </div>
      )}
    </ToolbarPopover>
  );
}
