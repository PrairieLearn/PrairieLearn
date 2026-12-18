import { mathjaxTexToSvg } from '../../lib/client/mathjax.js';

export interface Formula {
  source: string;
  tex: string;
  display: boolean;
}

// Follow the dollar boundaries used in chatMath.ts. In particular, an inline
// closer can't follow whitespace or precede a digit, as in "$5 and $10".
// Display math can span lines. Both forms allow escaped dollars inside TeX.
const math =
  /(?<![\\$])\$\$(?:[^$\\]|\\.)+\$\$(?!\$)|(?<![\\$\w])\$(?=\S)(?:[^$\\\r\n]|\\[^\r\n])+(?<!\s)\$(?![\w$])/gs;

export function parseComment(text: string) {
  const parts: (string | (Formula & { offset: number }))[] = [];
  let start = 0;
  for (const match of text.matchAll(math)) {
    const [source] = match;
    const display = source.startsWith('$$');
    const tex = (display ? source.slice(2, -2) : source.slice(1, -1)).trim();
    if (!tex) continue;
    parts.push(text.slice(start, match.index).replaceAll('\\$', '$'));
    parts.push({ source, tex, display, offset: match.index });
    start = match.index + source.length;
    // The display block already ends the line in both HTML and canvas.
    if (display && text[start] === '\n') start++;
  }
  parts.push(text.slice(start).replaceAll('\\$', '$'));
  return parts;
}

async function typeset({ tex, display }: Formula, color: string) {
  const svg = await mathjaxTexToSvg(tex, display);
  if (!svg || svg.querySelector('[data-mml-node="merror"]')) return null;

  // MathJax SVG uses 1000 units per em and a baseline at y=0. Keep the
  // dimensions relative so the same image scales with the note's font size.
  const { width, height, y } = svg.viewBox.baseVal;
  if (!(width > 0 && height > 0)) return null;
  svg.style.color = color;
  const image = new Image();
  image.src =
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(new XMLSerializer().serializeToString(svg));
  await image.decode();
  return { image, width: width / 1000, height: height / 1000, baseline: -y / 1000, display };
}

// Reuse the decoded images across previews, suggestions, canvas redraws and
// exports. Bound the cache since editing a formula generates intermediate TeX.
const rendered = new Map<string, ReturnType<typeof typeset>>();

export function renderFormula(formula: Formula, color = '#212529') {
  const key = color + formula.source;
  let result = rendered.get(key);
  if (!result) {
    // Leave the source readable if MathJax or the image fails to load.
    result = typeset(formula, color).catch(() => null);
    if (rendered.size >= 128) rendered.delete(rendered.keys().next().value!);
    rendered.set(key, result);
  }
  return result;
}
