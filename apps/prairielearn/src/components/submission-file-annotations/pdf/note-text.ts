import Konva from 'konva';

import type { Annotation } from '../../../lib/submission-file-annotations/pdf.js';
import { parseComment, renderFormula } from '../comment-math.js';

export const TEXT_FONT = 'Arial, sans-serif';

export function prepareNote(annotation: Annotation) {
  if (annotation.kind !== 'comment' && annotation.kind !== 'text') return;
  const parts = parseComment(annotation.text);
  if (parts.length === 1) return;
  const color = annotation.kind === 'comment' ? '#212529' : annotation.color;
  return Promise.all(
    parts.map(async (part) => {
      if (typeof part === 'string') return part;
      return (await renderFormula(part, color)) ?? part.source;
    }),
  );
}

export type NoteParts = Awaited<ReturnType<typeof prepareNote>>;

export function noteText(annotation: Annotation, parts?: NoteParts) {
  const { fontSize, text } = annotation;
  const boxed = annotation.kind === 'comment';
  const width = boxed
    ? Math.max(80, Math.min(320, annotation.width || 240))
    : Math.max(20, annotation.width);
  const padding = boxed ? 8 : 2;
  const typography = {
    fontFamily: TEXT_FONT,
    fontSize,
    fill: boxed ? '#212529' : annotation.color,
    lineHeight: boxed ? 1.3 : 1.25,
  };
  if (!parts) {
    return new Konva.Text({ ...typography, width, padding, text: text.replaceAll('\\$', '$') });
  }

  // Konva.Text can't mix text with images. Wrap words and inline equations
  // together, lining up their baselines. Display equations get their own row.
  const group = new Konva.Group({ width });
  const available = width - padding * 2;
  const lineHeight = typography.lineHeight * fontSize;
  const baseline = lineHeight / 2 + fontSize * 0.35;
  const line: { node: Konva.Text | Konva.Image; ascent: number }[] = [];
  let x = 0;
  let y = padding;

  function flush() {
    const ascent = Math.max(baseline, ...line.map((item) => item.ascent));
    const descent = Math.max(
      lineHeight - baseline,
      ...line.map((item) => item.node.height() - item.ascent),
    );
    for (const item of line) {
      item.node.y(y + ascent - item.ascent);
      group.add(item.node);
    }
    y += ascent + descent;
    line.length = 0;
    x = 0;
  }

  function append(node: Konva.Text | Konva.Image, ascent: number, display = false) {
    if (line.length && (display || x + node.width() > available)) flush();
    node.x(padding + (display ? (available - node.width()) / 2 : x));
    line.push({ node, ascent });
    x += node.width();
    if (display) flush();
  }

  for (const part of parts) {
    if (typeof part === 'string') {
      for (const word of part.match(/\n|[^\S\n]+|\S+/g) ?? []) {
        if (word === '\n') {
          flush();
          continue;
        }
        const node = new Konva.Text({ ...typography, text: word });
        if (!word.trim()) {
          if (line.length) x += node.width();
          node.destroy();
          continue;
        }
        if (node.width() > available) node.width(available);
        append(node, baseline);
      }
    } else {
      const scale = Math.min(fontSize, available / part.width);
      const node = new Konva.Image({
        image: part.image,
        width: part.width * scale,
        height: part.height * scale,
      });
      append(node, part.baseline * scale, part.display);
    }
  }
  if (line.length) flush();
  group.height(y + padding);
  return group;
}
