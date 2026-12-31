import { html } from '@prairielearn/html';

import { BaseHeadContents } from '../../../components/HeadContents.js';
import { QuestionContainer } from '../../../components/QuestionContainer.js';
import { QuestionPreviewScripts } from '../../../components/QuestionPreviewScripts.js';
import { compiledScriptTag } from '../../../lib/assets.js';
import type { UntypedResLocals } from '../../../lib/res-locals.types.js';

export function CourseAgentPreview({ resLocals }: { resLocals: UntypedResLocals }) {
  return html`
    <!doctype html>
    <html lang="en">
      <head>
        <script>
          // Nobody is there to answer a browser dialog, and an open one blocks the agent's calls.
          window.alert = () => {};
          window.confirm = () => true;
          window.prompt = () => null;
          addEventListener('beforeunload', (event) => event.stopImmediatePropagation(), true);
        </script>
        ${BaseHeadContents({
          resLocals,
          pageTitle: 'Question Preview',
          pageNote: resLocals.question.qid ?? undefined,
        })}
        ${compiledScriptTag('application.ts')} ${QuestionPreviewScripts({ resLocals })}
      </head>
      <body>
        <main id="content" class="container-fluid p-3">
          ${QuestionContainer({ resLocals, questionContext: 'instructor' })}
        </main>
      </body>
    </html>
  `.toString();
}
