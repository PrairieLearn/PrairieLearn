import hljs from 'highlight.js/lib/core';
import python from 'highlight.js/lib/languages/python';
import html from 'highlight.js/lib/languages/xml';
import { type DefaultTreeAdapterTypes, parseFragment } from 'parse5';

import {
  MAX_RICH_TEXT_SIZE,
  MAX_RICH_TEXT_TOKENS,
  type RichTextContent,
} from './submission-file-annotations/passage.js';

const highlighter = hljs.newInstance();
highlighter.registerLanguage('html', html);
highlighter.registerLanguage('python', python);

/** Keep only syntax classes and source offsets from the highlighter's escaped markup. */
export function prepareCode(
  bytes: Uint8Array,
  language: NonNullable<RichTextContent['codeLanguage']>,
): RichTextContent {
  if (bytes.byteLength > MAX_RICH_TEXT_SIZE) throw new Error('Code file exceeds the 2 MiB limit.');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll(/\r\n?/g, '\n');
  if (text.includes('\0')) throw new Error('Code files must be text without null bytes.');
  const highlighted = highlighter.highlight(text, { language }).value;
  const tokens: RichTextContent['tokens'] = [];
  let start = 0;
  function visit(node: DefaultTreeAdapterTypes.ChildNode, syntax?: string) {
    if ('value' in node) {
      for (const [index, part] of node.value.split('\n').entries()) {
        if (index > 0) {
          tokens.push({ type: 'text', start, end: start + 1 });
          start++;
        }
        if (part) {
          const end = start + part.length;
          tokens.push({ type: 'text', start, end, syntax });
          start = end;
        }
        if (tokens.length > MAX_RICH_TEXT_TOKENS) {
          throw new Error('Code file is too complex to annotate.');
        }
      }
    } else if ('tagName' in node) {
      const scope = node.attrs.find((attr) => attr.name === 'class')?.value.split(' ')[0];
      for (const child of node.childNodes) visit(child, scope ?? syntax);
    }
  }
  for (const child of parseFragment(highlighted).childNodes) visit(child);
  return { version: 1, text, tokens, codeLanguage: language };
}
