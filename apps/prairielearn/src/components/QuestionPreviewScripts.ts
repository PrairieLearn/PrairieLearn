import { html, unsafeHtml } from '@prairielearn/html';

import { assetPath, compiledScriptTag, nodeModulesAssetPath } from '../lib/assets.js';
import type { UntypedResLocals } from '../lib/res-locals.types.js';

export function QuestionPreviewScripts({ resLocals }: { resLocals: UntypedResLocals }) {
  return html`
    <meta
      name="mathjax-fonts-path"
      content="${nodeModulesAssetPath('@mathjax/mathjax-newcm-font')}"
    />
    ${compiledScriptTag('question.ts')}
    <script defer src="${nodeModulesAssetPath('mathjax/tex-svg.js')}"></script>
    <script>
      document.urlPrefix = '${resLocals.urlPrefix}';
    </script>
    ${
      resLocals.question.type !== 'Freeform'
        ? html`
            <script src="${nodeModulesAssetPath('lodash/lodash.min.js')}"></script>
            <script src="${assetPath('javascripts/require.js')}"></script>
            <script src="${assetPath('localscripts/question.js')}"></script>
            <script src="${assetPath('localscripts/questionCalculation.js')}"></script>
          `
        : ''
    }
    ${unsafeHtml(resLocals.extraHeadersHtml)}
  `;
}
