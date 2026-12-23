import { z } from 'zod';

import { html, unsafeHtml } from '@prairielearn/html';

import { nodeModulesAssetPath } from '../../lib/assets.js';
import type { RenderResultData } from '../../question-servers/types.js';

export function UnsavedSubmissionPreview({
  capturedAnswer,
  hasNewerSubmissionBeingGraded,
  hasWorkspace,
  parsedFiles = capturedAnswer._files,
  correctAnswer,
  rendered,
  notice,
}: {
  capturedAnswer: Record<string, unknown>;
  hasNewerSubmissionBeingGraded: boolean;
  hasWorkspace: boolean;
  parsedFiles?: unknown;
  correctAnswer?: Record<string, unknown>;
  rendered?: RenderResultData;
  notice?: string;
}) {
  const files = z
    .array(z.object({ name: z.string(), contents: z.string() }))
    .safeParse(parsedFiles);
  const fields = { ...capturedAnswer };
  if (files.success) delete fields._files;
  if (rendered) {
    // File elements move these encoded inputs into _files during parsing.
    for (const key of Object.keys(fields)) {
      if (/^_(?:file_upload|file_editor|rich_text_editor|image_capture)_[0-9a-f]{40}$/.test(key)) {
        delete fields[key];
      }
    }
  }
  const capturedFields = html`<pre><code>${JSON.stringify(fields, null, 2)}</code></pre>`;
  return html`
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Unsaved answer preview</title>
        <link
          href="${nodeModulesAssetPath('bootstrap/dist/css/bootstrap.min.css')}"
          rel="stylesheet"
        />
      </head>
      <body class="p-3">
        <main>
          ${
            hasNewerSubmissionBeingGraded
              ? html`<p class="alert alert-warning" role="alert">
                  A newer submission is being graded. Saving this draft now will cancel grading for
                  that submission.
                </p>`
              : ''
          }
          ${
            hasWorkspace
              ? html`<p class="alert alert-info">
                  This draft does not include a workspace snapshot. Saving it uses the current
                  workspace files.
                </p>`
              : ''
          }
          ${notice ? html`<p class="alert alert-info">${notice}</p>` : ''}
          ${
            rendered
              ? html`<p class="text-secondary small">
                  This static preview may omit interactive content and course images. Captured
                  answer data and any available file downloads appear below.
                </p>`
              : ''
          }
          ${
            rendered
              ? html`<section aria-labelledby="question-heading">
                  <h1 id="question-heading" class="h5">Question</h1>
                  <fieldset class="question-body" disabled>
                    <legend class="visually-hidden">Question inputs</legend>
                    ${unsafeHtml(rendered.questionHtml)}
                  </fieldset>
                </section>`
              : ''
          }
          <section class="mt-3" aria-labelledby="submission-heading">
            <h2 id="submission-heading" class="h5">Captured answer</h2>
            ${
              rendered
                ? html` <div class="submission-body">
                      ${unsafeHtml(rendered.submissionHtmls[0] ?? '')}
                    </div>
                    <details>
                      <summary>View captured answer data</summary>
                      ${capturedFields}
                    </details>`
                : capturedFields
            }
            ${
              files.success && files.data.length > 0
                ? html` <h3 class="h6 mt-3">Captured files</h3>
                    <ul>
                      ${files.data.map(
                        (file) => html`
                          <li>
                            <a
                              href="data:application/octet-stream;base64,${file.contents}"
                              download="${file.name}"
                              >Download ${file.name}</a
                            >
                          </li>
                        `,
                      )}
                    </ul>`
                : ''
            }
          </section>
          ${
            rendered || correctAnswer
              ? html`<section class="mt-3" aria-labelledby="answer-heading">
                  <h2 id="answer-heading" class="h5">Correct answer</h2>
                  <div class="answer-body">
                    ${rendered ? unsafeHtml(rendered.answerHtml) : html`<pre><code>${JSON.stringify(correctAnswer, null, 2)}</code></pre>`}
                  </div>
                </section>`
              : ''
          }
        </main>
      </body>
    </html>
  `;
}
