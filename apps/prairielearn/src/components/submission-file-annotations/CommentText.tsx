import { type ReactNode, useEffect, useState } from 'react';

import { type Formula, parseComment, renderFormula } from './comment-math.js';

function Equation({ source, tex, display }: Formula) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof renderFormula>>>(null);
  useEffect(() => {
    void renderFormula({ source, tex, display }).then(setResult);
  }, [source, tex, display]);

  if (!result) return source;
  return (
    <img
      alt={tex}
      src={result.image.src}
      className={display ? 'd-block mx-auto my-2 mw-100' : 'mw-100'}
      style={{
        width: result.width + 'em',
        verticalAlign: result.baseline - result.height + 'em',
      }}
    />
  );
}

export function CommentText({ text, inlineCode = false }: { text: string; inlineCode?: boolean }) {
  const parts: ReactNode[] = [];
  let start = 0;

  function appendText(end: number) {
    for (const part of parseComment(text.slice(start, end))) {
      parts.push(
        typeof part === 'string' ? (
          part
        ) : (
          <Equation key={start + part.offset + part.source} {...part} />
        ),
      );
    }
  }

  // Parse math only outside code so dollar signs and backslashes in snippets stay literal.
  if (inlineCode) {
    for (const match of text.matchAll(/(?<![\\`])`([^`\r\n]+)`(?!`)/g)) {
      appendText(match.index);
      parts.push(
        <code key={match.index} className="bg-body-secondary text-body rounded px-1">
          {match[1]}
        </code>,
      );
      start = match.index + match[0].length;
    }
  }
  appendText(text.length);
  // Keep page-wide MathJax runs from reinterpreting prices in the plain text.
  return (
    <span className="mathjax_ignore" style={{ whiteSpace: 'pre-wrap' }}>
      {parts}
    </span>
  );
}
