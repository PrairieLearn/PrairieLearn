import clsx from 'clsx';
import { type ComponentProps, type ReactNode, useEffect, useId, useState } from 'react';
import CloseButton from 'react-bootstrap/CloseButton';

import { type Formula, parseComment, renderFormula } from './comment-math.js';

export function CommentInput({
  codeTitle,
  onClose,
  children,
  ...props
}: ComponentProps<'textarea'> & { codeTitle?: string; onClose: () => void }) {
  const id = useId();
  const hintId = `${id}-hint`;
  return (
    <>
      <div className="d-flex align-items-center justify-content-between gap-2 mb-2">
        {codeTitle ? (
          <h3 className="h6 mb-0">{codeTitle}</h3>
        ) : (
          <label className="h6 mb-0" htmlFor={id}>
            Comment
          </label>
        )}
        <CloseButton aria-label="Close annotation" onClick={onClose} />
      </div>
      {children}
      <textarea
        {...props}
        id={id}
        className="annotation-comment-input form-control form-control-sm bg-body-tertiary"
        rows={2}
        placeholder="Write a comment"
        aria-label={codeTitle ? 'Comment' : undefined}
        aria-describedby={codeTitle ? undefined : hintId}
      />
      {!codeTitle && (
        <div id={hintId} className="form-text mathjax_ignore">
          Use $…$ for inline math or $$…$$ for display math.
        </div>
      )}
    </>
  );
}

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

export function CommentText({
  text,
  preview = false,
  inlineCode = false,
}: {
  text: string;
  preview?: boolean;
  inlineCode?: boolean;
}) {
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
  if (preview && parts.length === 1) return null;
  // Keep page-wide MathJax runs from reinterpreting prices in the plain text.
  return (
    <span
      className={clsx(
        'mathjax_ignore',
        preview && 'd-block mt-2 border-start ps-2 text-break overflow-auto',
      )}
      role={preview ? 'group' : undefined}
      aria-label={preview ? 'Comment preview' : undefined}
      style={{ whiteSpace: 'pre-wrap' }}
    >
      {parts}
    </span>
  );
}
