import { useEffect, useState } from 'react';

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

export function CommentText({ text }: { text: string }) {
  const parts = parseComment(text).map((part) =>
    typeof part === 'string' ? part : <Equation key={part.offset + part.source} {...part} />,
  );
  // Keep page-wide MathJax runs from reinterpreting prices in the plain text.
  return (
    <span className="mathjax_ignore" style={{ whiteSpace: 'pre-wrap' }}>
      {parts}
    </span>
  );
}
