import { type DefaultTreeAdapterTypes, html as htmlSpec, parseFragment } from 'parse5';

import {
  MAX_RICH_TEXT_DEPTH,
  MAX_RICH_TEXT_SIZE,
  MAX_RICH_TEXT_TOKENS,
  type RichTextContent,
  type RichTextTag,
  RichTextTagSchema,
} from './submission-file-annotations/passage.js';

const skip = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'template',
  'noscript',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'title',
  'head',
  'link',
  'meta',
  'base',
]);
const block = new Set([
  'p',
  'div',
  'pre',
  'blockquote',
  'li',
  'tr',
  'table',
  'caption',
  'ul',
  'ol',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
const onlyElements = new Set(['ol', 'ul', 'table', 'thead', 'tbody', 'tfoot', 'tr']);
const aliases = new Map<string, RichTextTag>([
  ['b', 'strong'],
  ['i', 'em'],
  ['del', 's'],
  ['strike', 's'],
]);
const tags = new Map<string, RichTextTag>(RichTextTagSchema.options.map((tag) => [tag, tag]));

/** Produce inert, versioned presentation data once, before any submitted markup reaches the browser. */
export function prepareRichText(bytes: Uint8Array): RichTextContent {
  if (bytes.byteLength > MAX_RICH_TEXT_SIZE) {
    throw new Error('Rich-text answer exceeds the 2 MiB limit.');
  }
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // Bound the parser's work before it materializes a tree. Quill escapes literal '<' in answer text.
  let delimiters = 0;
  for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i + 1)) {
    if (++delimiters > MAX_RICH_TEXT_TOKENS) {
      throw new Error('Rich-text answer is too complex to annotate.');
    }
  }
  const { childNodes } = parseFragment(html);
  const tokens: RichTextContent['tokens'] = [];
  let text = '';
  let count = 0;
  let separator = '';
  let endsInNewline = false;

  function separate(value: string) {
    if (text && (value === '\n' || !separator)) separator = value;
  }
  function append(value: string) {
    if (!value) return;
    if (separator && !endsInNewline) text += separator;
    separator = '';
    const start = text.length;
    text += value;
    endsInNewline = value.endsWith('\n');
    tokens.push({ type: 'text', start, end: text.length });
  }

  function visit(node: DefaultTreeAdapterTypes.ChildNode, depth: number, parent?: string) {
    if (++count > MAX_RICH_TEXT_TOKENS / 2 || depth > MAX_RICH_TEXT_DEPTH) {
      throw new Error('Rich-text answer is too complex to annotate.');
    }
    if ('value' in node) {
      // Quill serializes spaces as &nbsp;. Use breakable spaces for reflow and keyboard search.
      if (!(parent && onlyElements.has(parent) && !node.value.trim())) {
        append(node.value.replaceAll('\u00a0', ' '));
      }
      return;
    }
    if (!('tagName' in node) || node.namespaceURI !== htmlSpec.NS.HTML || skip.has(node.tagName)) {
      return;
    }
    const name = node.tagName;
    const attr = (key: string) => node.attrs.find(({ name }) => name === key)?.value;
    if (name === 'br' || name === 'hr') {
      text += '\n';
      endsInNewline = true;
      separator = '';
      tokens.push({ type: 'br' });
      return;
    }
    if (name === 'img' || name === 'video' || name === 'audio') {
      const alt = attr('alt')?.trim();
      append(
        alt
          ? `[${name === 'img' ? 'Image' : 'Media'}: ${alt}]`
          : `[${name === 'img' ? 'Image' : 'Media'}]`,
      );
      return;
    }
    if (
      name === 'span' &&
      attr('class')?.split(/\s+/).includes('ql-formula') &&
      attr('data-value')
    ) {
      tokens.push({ type: 'open', tag: 'code' });
      append(`$${attr('data-value')}$`);
      tokens.push({ type: 'close' });
      return;
    }
    const tag = aliases.get(name) ?? tags.get(name);
    const boundary = block.has(name) ? '\n' : name === 'td' || name === 'th' ? '\t' : '';
    if (boundary) separate(boundary);
    if (tag) tokens.push({ type: 'open', tag });
    for (const child of node.childNodes) visit(child, depth + 1, tag ?? parent);
    if (tag) tokens.push({ type: 'close' });
    if (boundary) separate(boundary);
  }
  for (const child of childNodes) visit(child, 1);
  if (tokens.length > MAX_RICH_TEXT_TOKENS) {
    throw new Error('Rich-text answer is too complex to annotate.');
  }
  if (text.length > MAX_RICH_TEXT_SIZE) {
    throw new Error('Rich-text presentation exceeds the 2 MiB limit.');
  }
  return { version: 1, text, tokens };
}
