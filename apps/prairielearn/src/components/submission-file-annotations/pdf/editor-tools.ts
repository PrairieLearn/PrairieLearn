import type { Annotation, AnnotationKind } from '../../../lib/submission-file-annotations/pdf.js';

export const TOOLS = [
  {
    id: 'select',
    name: 'Select',
    label: 'Select & move',
    shortcut: 'V',
    icon: 'cursor',
    hint: 'Drag an area to select markup. Shift-click to add objects, then drag or resize them together.',
  },
  {
    id: 'pen',
    name: 'Pen',
    label: 'Freehand pen',
    shortcut: 'P',
    icon: 'pencil',
    hint: 'Draw on the page with a mouse, pen, or touch.',
  },
  {
    id: 'highlighter',
    name: 'Highlight',
    label: 'Highlighter',
    shortcut: 'H',
    icon: 'highlighter',
    hint: 'Select text to highlight it. Start on blank space for freehand highlighting.',
  },
  {
    id: 'rectangle',
    name: 'Rectangle',
    label: 'Rectangle',
    shortcut: 'R',
    icon: 'square',
    hint: 'Drag on the page to draw a rectangle.',
  },
  {
    id: 'ellipse',
    name: 'Ellipse',
    label: 'Ellipse',
    shortcut: 'O',
    icon: 'circle',
    hint: 'Drag on the page to draw an ellipse.',
  },
  {
    id: 'arrow',
    name: 'Arrow',
    label: 'Arrow',
    shortcut: 'A',
    icon: 'arrow-up-right',
    hint: 'Drag from the tail to the tip of your arrow.',
  },
  {
    id: 'text',
    name: 'Text',
    label: 'Text note',
    shortcut: 'T',
    icon: 'fonts',
    hint: 'Click to add a note, select text to comment, or drag from a spot to place a note with an arrow pointing back to it.',
  },
  {
    id: 'emoji',
    name: 'Emoji',
    label: 'Emoji stamp',
    shortcut: 'E',
    icon: 'emoji-smile',
    hint: 'Choose a stamp, then click on the page to place it.',
  },
] as const;
export type Tool = (typeof TOOLS)[number]['id'];
export const EMOJI_SIZES = { Small: 0.65, Medium: 1, Large: 1.5 } as const;
export interface EmojiStampSettings {
  text: string;
  scale: number;
}
export interface BrushSettings {
  color: string;
  strokeWidth: number;
  fontSize: number;
}
export const DEFAULT_BRUSH: BrushSettings = {
  color: '#2563eb',
  strokeWidth: 2.5,
  fontSize: 16,
};

// The width control uses pen units even when applying a broad highlighter stroke.
const HIGHLIGHTER_SCALE = 6;

export function strokeWidthFor(kind: Tool | AnnotationKind, width: number) {
  return kind === 'highlighter' ? Math.max(12, width * HIGHLIGHTER_SCALE) : width;
}

export function brushFor({ color, fontSize, strokeWidth, kind }: Annotation): BrushSettings {
  return {
    color,
    fontSize,
    strokeWidth: kind === 'highlighter' ? strokeWidth / HIGHLIGHTER_SCALE : strokeWidth,
  };
}
