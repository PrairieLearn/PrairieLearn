import clsx from 'clsx';
import { type CSSProperties, Fragment, type ReactNode, createElement, memo } from 'react';

import {
  type RichTextAnnotationDocument,
  type RichTextContent,
  type RichTextTag,
  type TextAnchor,
  codeLineRange,
} from '../../../lib/submission-file-annotations/passage.js';
import { RubricReference } from '../CommentSuggestions.js';
import { CommentText } from '../CommentText.js';

function CodeComment({
  annotation,
  lastLine,
  interactive,
}: {
  annotation: RichTextAnnotationDocument['annotations'][number];
  lastLine: number;
  interactive?: boolean;
}) {
  const range = codeLineRange(annotation.quote, lastLine);
  return (
    <span className="annotation-code-comment" role="note" aria-label={`Comment on ${range}`}>
      <span className="d-block border rounded bg-body text-body text-break overflow-hidden">
        <span className="d-flex align-items-center gap-2 px-3 py-1 small border-bottom bg-body-tertiary text-body-secondary">
          <i className="bi bi-chat-left-text" aria-hidden="true" />
          Comment on {range}
          {interactive && (
            <button
              type="button"
              className="btn btn-link btn-sm py-0 px-1 ms-auto"
              data-code-comment-id={annotation.id}
              aria-label={`Edit comment on ${range}`}
              aria-haspopup="dialog"
            >
              Edit
            </button>
          )}
        </span>
        <span className="d-block px-3 py-2">
          {annotation.comment && <CommentText text={annotation.comment} inlineCode />}
          {annotation.rubricEvidence && <RubricReference reference={annotation.rubricEvidence} />}
        </span>
      </span>
    </span>
  );
}

/** Walk the markup and the sorted highlight boundaries once, including overlapping comments. */
export const Answer = memo(function Answer({
  content,
  document,
  prefix,
  activePassage,
  searchPreview,
  interactive,
  highlighting,
}: {
  content: RichTextContent;
  document: RichTextAnnotationDocument;
  prefix: string;
  activePassage?: TextAnchor | null;
  searchPreview?: boolean;
  highlighting?: boolean;
  interactive?: boolean;
}) {
  const boundaries = new Map<
    number,
    { delta: number; starts: RichTextAnnotationDocument['annotations'] }
  >();
  function boundary(position: number) {
    const entry = boundaries.get(position) ?? { delta: 0, starts: [] };
    boundaries.set(position, entry);
    return entry;
  }
  for (const annotation of document.annotations) {
    const from = boundary(annotation.start);
    from.delta++;
    from.starts.push(annotation);
    boundary(annotation.end).delta--;
  }
  if (activePassage) {
    boundary(activePassage.start);
    boundary(activePassage.end);
  }
  const positions = [...boundaries.keys()].sort((a, b) => a - b);
  const parents: { tag: RichTextTag; key: number; children: ReactNode[] }[] = [];
  let children: ReactNode[] = [];
  const lines: ReactNode[] = [];
  const comments = content.codeLanguage
    ? document.annotations
        .filter((item) => item.comment || item.rubricEvidence)
        .sort((a, b) => a.end - b.end)
    : [];
  let nextComment = 0;
  let lineNumber = 0;
  let lineStart = 0;
  function finishCodeLine(end: number) {
    const LineNumber = interactive ? 'button' : 'span';
    lineNumber++;
    lines.push(
      <span key={`line-${lineStart}`} className="annotation-code-line">
        <LineNumber
          className="annotation-line-number"
          data-line-number={lineNumber}
          {...(interactive
            ? {
                type: 'button',
                'aria-label': `Select line ${lineNumber}`,
                'aria-haspopup': highlighting ? undefined : 'dialog',
                title: highlighting ? 'Highlight line' : 'Add a line comment',
              }
            : { 'aria-hidden': true })}
        />
        {children}
        {/* An empty final row needs a line box for native selection to copy the trailing newline. */}
        {lineStart === content.text.length && <br />}
      </span>,
    );
    // Keep feedback outside the numbered row so selecting the line only captures source text.
    while (nextComment < comments.length && comments[nextComment].end <= end + 1) {
      const annotation = comments[nextComment++];
      lines.push(
        <CodeComment
          key={`comment-${annotation.id}`}
          annotation={annotation}
          lastLine={lineNumber}
          interactive={interactive}
        />,
      );
    }
    children = [];
    lineStart = end + 1;
  }
  let next = 0;
  let coverage = 0;
  const highlights: RichTextAnnotationDocument['annotations'] = [];
  for (const [index, token] of content.tokens.entries()) {
    switch (token.type) {
      case 'open':
        parents.push({ tag: token.tag, key: index, children });
        children = [];
        break;
      case 'close': {
        const parent = parents.pop()!;
        const element = createElement(
          parent.tag,
          {
            key: parent.key,
            className: parent.tag === 'table' ? 'table table-bordered table-sm' : undefined,
          },
          children,
        );
        children = parent.children;
        children.push(element);
        break;
      }
      case 'br':
        children.push(<br key={index} />);
        break;
      case 'text': {
        // Preserve literal newlines between numbered rows, including in native copy and selection.
        const newline = content.codeLanguage && content.text[token.start] === '\n';
        if (newline) finishCodeLine(token.start);
        const target = newline ? lines : children;
        for (let from = token.start; from < token.end;) {
          while (next < positions.length && positions[next] <= from) {
            const edge = boundaries.get(positions[next++])!;
            coverage += edge.delta;
            // An overlapping comment keeps the highlight beneath it. A nested color
            // takes precedence until its range ends, then the previous color resumes.
            for (const item of edge.starts) {
              if (item.highlightColor) highlights.push(item);
            }
            while (highlights.length && highlights.at(-1)!.end <= from) highlights.pop();
          }
          const color = highlights.at(-1)?.highlightColor;
          const to = Math.min(token.end, positions[next] ?? token.end);
          const selected =
            activePassage != null && from >= activePassage.start && from < activePassage.end;
          const starts = boundaries.get(from)?.starts;
          const match = searchPreview && activePassage?.start === from;
          const trigger = match ? activePassage : starts?.[0];
          const text = content.text.slice(from, to);
          target.push(
            <Fragment key={`text-${from}`}>
              {starts?.map(({ id }) => (
                <span key={id} id={`${prefix}-${id}`} />
              ))}
              {coverage || selected ? (
                <mark
                  className={clsx(
                    'p-0',
                    !selected && token.syntax,
                    selected && 'bg-primary-subtle text-primary-emphasis',
                    selected &&
                      (!content.codeLanguage || !interactive || searchPreview) &&
                      'text-decoration-underline',
                  )}
                  style={color && !selected ? { backgroundColor: `${color}40` } : undefined}
                  data-rich-active={selected || undefined}
                  data-rich-start={from}
                  {...(interactive &&
                    trigger && {
                      role: 'button',
                      tabIndex: 0,
                      'aria-label': match
                        ? `${highlighting ? 'Highlight' : 'Comment on'} match: ${trigger.quote}`
                        : `Open annotation: ${trigger.quote}`,
                      'aria-haspopup': match && highlighting ? undefined : 'dialog',
                    })}
                >
                  {text}
                </mark>
              ) : (
                <span className={token.syntax} data-rich-start={from}>
                  {text}
                </span>
              )}
            </Fragment>,
          );
          from = to;
        }
        break;
      }
    }
  }
  if (content.codeLanguage) {
    finishCodeLine(content.text.length);
    return (
      <pre
        className={clsx('annotation-code hljs mb-0', interactive && 'annotation-code-editable')}
        style={{ '--line-number-width': `${String(lineNumber).length}ch` } as CSSProperties}
      >
        <code>{lines}</code>
      </pre>
    );
  }
  if (!content.text.trim()) {
    return <p className="text-muted mb-0">This answer contains no text to annotate.</p>;
  }
  return <>{children}</>;
});
