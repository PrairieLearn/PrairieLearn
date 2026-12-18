import { onDocumentReady } from '@prairielearn/browser-utils';

onDocumentReady(() => {
  const modal = document.querySelector('#notebook-preview')!;
  const title = modal.querySelector<HTMLElement>('.modal-title')!;
  const body = modal.querySelector<HTMLElement>('[data-notebook-assets]')!;
  const assets: Record<string, string> = JSON.parse(body.dataset.notebookAssets!);

  modal.addEventListener('show.bs.modal', async (event) => {
    const button = event.relatedTarget!;
    const controller = new AbortController();
    const { signal } = controller;
    modal.addEventListener(
      'hidden.bs.modal',
      () => {
        controller.abort();
        body.replaceChildren();
      },
      { once: true },
    );

    title.textContent = button.dataset.notebookName!;
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading notebook…';
    const preview = document.createElement('div');
    body.replaceChildren(status, preview);
    try {
      const [response, { renderNotebook }] = await Promise.all([
        fetch(button.dataset.notebookUrl!, { signal }),
        import(assets['pl-file-preview/notebook.js']),
      ]);
      if (!response.ok) throw new Error(`Could not load notebook (${response.status}).`);
      await renderNotebook(preview, await response.text(), assets);
      status.remove();
    } catch (error) {
      if (signal.aborted) return;
      console.error('Could not preview notebook.', error);
      status.className = 'alert alert-warning mb-0';
      status.textContent =
        'Unable to preview this notebook. Close the preview to download the original file.';
    }
  });
});
