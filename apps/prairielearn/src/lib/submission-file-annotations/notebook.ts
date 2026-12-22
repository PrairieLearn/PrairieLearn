import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';

import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';
import { z } from 'zod';

import { type HtmlSafeString, html, unsafeHtml } from '@prairielearn/html';

import { MAX_INPUT_PIXELS, prepareAnnotationImage } from '../image-to-pdf.js';
import { createPdfOutput } from '../printing/pdf-output.js';
import { getLocalPrintRenderer } from '../printing/print-renderer.js';
import { MAX_PDF_PREVIEW_OUTPUT_BYTES } from '../submission-files.js';

import { SubmissionFileAnnotationError } from './error.js';
import { MAX_RICH_TEXT_SIZE } from './passage.js';

// Jupyter stores multiline values either as a single string or as chunks including their newlines.
const multiline = z.union([z.string(), z.array(z.string()).transform((lines) => lines.join(''))]);
const outputSchema = z.object({
  output_type: z.string(),
  text: multiline.optional(),
  traceback: z.array(z.string()).optional(),
  ename: z.string().optional(),
  evalue: z.string().optional(),
  data: z
    .object({
      'image/png': multiline.optional(),
      'image/jpeg': multiline.optional(),
      'text/plain': multiline.optional(),
      'text/markdown': multiline.optional(),
    })
    .optional(),
});
const cellSchema = z.object({
  cell_type: z.enum(['markdown', 'code', 'raw']),
  source: multiline,
  execution_count: z.int().nullish(),
  outputs: z.array(outputSchema).max(1_000).optional(),
});
const notebookSchema = z.object({
  nbformat: z.literal(4),
  metadata: z
    .object({
      language_info: z.object({ name: z.string() }).optional(),
      kernelspec: z.object({ language: z.string().optional() }).optional(),
    })
    .optional(),
  cells: z.array(cellSchema).min(1).max(1_000),
});

// Keep submitted HTML literal and omit links and external resources from the printed document.
const markdown = new Marked({
  renderer: {
    html: ({ text }) => html`${text}`.toString(),
    image: ({ text }) => html`[${text || 'Image'}]`.toString(),
    link({ tokens }) {
      return this.parser.parseInline(tokens);
    },
  },
});
const syntaxStyle = readFileSync(
  new URL(import.meta.resolve('highlight.js/styles/github.css')),
  'utf8',
);

async function renderNotebook(bytes: Buffer) {
  const notebook = notebookSchema.parse(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
  );
  const language =
    notebook.metadata?.language_info?.name ?? notebook.metadata?.kernelspec?.language ?? 'python';
  let remainingPixels = MAX_INPUT_PIXELS;
  let remainingText = MAX_RICH_TEXT_SIZE;
  // Even a small stream of blank lines can exceed the PDF editor's 1,000-page limit.
  let remainingLines = 50_000;

  function renderText(text: string, kind: 'code' | 'markdown' | 'raw') {
    remainingText -= Buffer.byteLength(text);
    remainingLines -= 1 + (text.match(/\r\n?|\n/g)?.length ?? 0);
    if (remainingText < 0 || remainingLines < 0) {
      throw new SubmissionFileAnnotationError(
        'BAD_REQUEST',
        'This notebook contains too much text to annotate.',
      );
    }
    // Large cells still print in full, without expensive syntax or Markdown parsing.
    if (text.length <= 50_000) {
      if (kind === 'markdown') return unsafeHtml(markdown.parse(text, { async: false }));
      if (kind === 'code' && hljs.getLanguage(language)) {
        return html`<pre>${unsafeHtml(hljs.highlight(text, { language }).value)}</pre>`;
      }
    }
    return html`<pre>${text}</pre>`;
  }

  async function renderOutput(output: z.infer<typeof outputSchema>) {
    const { data } = output;
    const image = data?.['image/png'] ?? data?.['image/jpeg'];
    if (image) {
      const preview = await prepareAnnotationImage(Buffer.from(image, 'base64'));
      remainingPixels -= preview.info.width * preview.info.height;
      if (remainingPixels < 0) {
        throw new SubmissionFileAnnotationError(
          'BAD_REQUEST',
          'This notebook contains too many image pixels to annotate.',
        );
      }
      return html`<img
        alt="Notebook output"
        src="data:image/${preview.info.format};base64,${preview.data.toString('base64')}"
      />`;
    }
    if (data?.['text/markdown']) return renderText(data['text/markdown'], 'markdown');
    const text =
      output.output_type === 'error'
        ? output.traceback?.join('\n') || `${output.ename}: ${output.evalue}`
        : (output.text ?? data?.['text/plain']);
    if (text == null) return html`<em>This output has no printable representation.</em>`;
    return renderText(stripVTControlCharacters(text), 'raw');
  }

  const cells: HtmlSafeString[] = [];
  for (const { cell_type, source, outputs, execution_count } of notebook.cells) {
    const content = renderText(source, cell_type);
    if (cell_type !== 'code') {
      cells.push(html`<section>${content}</section>`);
      continue;
    }
    const results: HtmlSafeString[] = [];
    for (const output of outputs ?? []) {
      results.push(
        html`<div class="${output.output_type === 'error' ? 'error' : ''}">
          ${await renderOutput(output)}
        </div>`,
      );
    }
    const n = execution_count ?? ' ';
    cells.push(
      html`<section>
        <div class="input"><span>In [${n}]</span>${content}</div>
        ${results.length ? html`<div class="output"><span>Out [${n}]</span>${results}</div>` : ''}
      </section>`,
    );
  }
  return html`<!doctype html>
    <html data-print-status="ready">
      <head>
        <meta charset="utf-8" />
        <meta
          http-equiv="Content-Security-Policy"
          content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'"
        />
        <title>Jupyter notebook</title>
        <style>
          ${unsafeHtml(syntaxStyle)}
          @page { size: letter; margin: 0.6in; }
          body { margin: 0; font: 11pt/1.5 sans-serif; color: #202b3b; overflow-wrap: anywhere; }
          /* Keep the PDF text layer in cell order, including the positioned prompts. */
          section, .input, .output { isolation: isolate; }
          section { margin-top: 10pt; margin-left: 58pt; }
          h1, h2, h3 { line-height: 1.2; margin: 0 0 8pt; break-after: avoid; }
          h1 { font-size: 19pt; }
          h2 { font-size: 15pt; }
          p { margin: 6pt 0; }
          code, pre, span { font-family: Menlo, Consolas, "DejaVu Sans Mono", monospace; }
          pre { margin: 0; font-size: 10pt; line-height: 1.4; white-space: pre-wrap; tab-size: 4; }
          .input, .output { position: relative; padding: 7pt 10pt; break-inside: avoid; }
          .input:has(+ .output) { break-after: avoid; }
          .output { padding-bottom: 0; }
          .input { background: #f2f6fc; border: 1px solid #d5e1f2; border-radius: 4pt; }
          .input > span, .output > span { position: absolute; z-index: -1; right: calc(100% + 7pt); color: #315fa4; font: 8.5pt/14pt monospace; width: 50pt; white-space: pre-wrap; text-align: right; }
          .output > span { color: #a04b18; }
          .error { color: #982435; }
          img { max-width: 100%; max-height: 8in; }
          table { border-collapse: collapse; max-width: 100%; }
          th, td { border: 1px solid #d5dce5; padding: 3pt 5pt; }
        </style>
      </head>
      <body>
        ${cells}
      </body>
    </html>`.toString();
}

export async function convertNotebookToPdf(bytes: Buffer) {
  let source: string;
  try {
    source = await renderNotebook(bytes);
  } catch (error) {
    if (error instanceof SubmissionFileAnnotationError) throw error;
    throw new SubmissionFileAnnotationError(
      'BAD_REQUEST',
      'This file is not a readable Jupyter notebook (nbformat 4).',
    );
  }

  // Keep student submissions on this server, even when exam printing uses a remote browser.
  const pdf = await getLocalPrintRenderer()
    .render(
      { url: 'http://localhost/notebook', html: source, runScripts: false },
      createPdfOutput(),
    )
    .catch(() => {
      throw new SubmissionFileAnnotationError(
        'SERVICE_UNAVAILABLE',
        'Could not prepare this notebook PDF. Try again or download the original notebook.',
      );
    });
  if (pdf.length > MAX_PDF_PREVIEW_OUTPUT_BYTES) {
    throw new SubmissionFileAnnotationError('BAD_REQUEST', 'The converted PDF exceeds 32 MiB.');
  }
  return pdf;
}
