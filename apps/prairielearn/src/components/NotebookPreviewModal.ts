import { createRequire } from 'node:module';

import { mapValues } from 'es-toolkit';

import { html } from '@prairielearn/html';

import { compiledScriptTag, coreElementAssetPath, nodeModulesAssetPath } from '../lib/assets.js';
import { ElementCoreJsonSchema } from '../schemas/infoElementCore.js';

import { Modal } from './Modal.js';

// Questions can accept notebooks without including pl-file-preview in their HTML.
const { dynamicDependencies } = ElementCoreJsonSchema.parse(
  createRequire(import.meta.url)('../../elements/pl-file-preview/info.json'),
);

export function NotebookPreviewModal() {
  const assets = {
    ...mapValues(dynamicDependencies?.nodeModulesScripts ?? {}, (path) =>
      nodeModulesAssetPath(path),
    ),
    ...mapValues(dynamicDependencies?.elementScripts ?? {}, (path) =>
      coreElementAssetPath(`pl-file-preview/${path}`),
    ),
  };

  return html`
    ${compiledScriptTag('notebookPreview.ts')}
    ${Modal({
      id: 'notebook-preview',
      title: 'Notebook preview',
      form: false,
      size: 'modal-xl',
      body: html`
        <div
          class="overflow-auto"
          style="max-height: 70vh"
          data-notebook-assets="${JSON.stringify(assets)}"
        ></div>
      `,
      footer: html`
        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
      `,
    })}
  `;
}
