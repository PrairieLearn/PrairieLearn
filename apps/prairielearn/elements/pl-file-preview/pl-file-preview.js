async function downloadFile(path, name) {
  const result = await fetch(path, { method: 'GET' });
  if (!result.ok) {
    throw new Error(`Failed to download file: ${result.status}`);
  }
  const blob = await result.blob();
  const aElement = document.createElement('a');
  aElement.setAttribute('download', name);
  const href = URL.createObjectURL(blob);
  aElement.href = href;
  aElement.setAttribute('target', '_blank');
  aElement.click();
  URL.revokeObjectURL(href);
}

function escapePath(path) {
  return path
    .replace(/^\//, '')
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

export default class PLFilePreview {
  constructor(uuid) {
    const filePreview = document.querySelector('#file-preview-' + uuid);
    const submissionFilesUrl = filePreview.dataset.submissionFilesUrl;

    const initializeItem = (item) => {
      const file = item.dataset.file;
      const escapedFileName = escapePath(file);
      const path = `${submissionFilesUrl}/${escapedFileName}`;

      const infoMessage = item.querySelector('.js-info-alert');
      const errorMessage = item.querySelector('.js-error-alert');

      function showInfoMessage(message) {
        infoMessage.textContent = message;
        infoMessage.classList.remove('d-none');
      }

      function showErrorMessage(message) {
        errorMessage.textContent = message;
        errorMessage.classList.remove('d-none');
      }

      function hideErrorMessage() {
        errorMessage.classList.add('d-none');
      }

      const toggleShowPreviewText = item.querySelector('.js-toggle-show-preview-text');
      const toggleExpandPreviewText = item.querySelector('.js-toggle-expand-preview-text');

      const preview = item.querySelector('.file-preview');
      const container = item.querySelector('.file-preview-container');
      const notebookPreview = item.querySelector('.js-notebook-preview');
      const pre = preview.querySelector('pre');

      const downloadButton = item.querySelector('.file-preview-download');
      downloadButton.addEventListener('click', () => {
        downloadFile(path, file)
          .then(() => {
            hideErrorMessage();
          })
          .catch((err) => {
            console.error(err);
            showErrorMessage('An error occurred while downloading the file.');
          });
      });

      const expandButton = item.querySelector('.file-preview-expand');

      function updateExpandButton(expanded) {
        toggleExpandPreviewText.textContent = expanded ? 'Collapse' : 'Expand';
        if (expanded) {
          expandButton.querySelector('.fa-expand').classList.add('d-none');
          expandButton.querySelector('.fa-compress').classList.remove('d-none');
        } else {
          expandButton.querySelector('.fa-expand').classList.remove('d-none');
          expandButton.querySelector('.fa-compress').classList.add('d-none');
        }
      }

      function toggleExpanded(expanded) {
        const shouldExpand = expanded ?? !container.style.maxHeight;

        // The container has a class with a `max-height` set which will only take
        // effect if there is no `max-height` set via the `style` attribute.
        if (shouldExpand) {
          container.style.maxHeight = 'none';
          updateExpandButton(true);
        } else {
          container.style.removeProperty('max-height');
          updateExpandButton(false);
        }
      }

      expandButton.addEventListener('click', () => toggleExpanded());

      let wasOpened = false;
      let isLoading = false;

      preview.addEventListener('show.bs.collapse', () => {
        toggleShowPreviewText.textContent = 'Hide preview';

        if (wasOpened || isLoading) return;
        isLoading = true;

        const code = preview.querySelector('code');
        const img = preview.querySelector('img');
        const pdf = preview.querySelector('object');

        fetch(path, { method: 'GET' })
          .then((result) => {
            if (!result.ok) {
              throw new Error(`Failed to download file: ${result.status}`);
            }
            return result.blob();
          })
          .then(async (blob) => {
            hideErrorMessage();

            const type = blob.type;
            if (type === 'text/plain') {
              const text = await blob.text();
              if (escapedFileName.endsWith('.ipynb')) {
                try {
                  const { renderNotebook } = await import('pl-file-preview/notebook.js');
                  await renderNotebook(notebookPreview, text);
                  notebookPreview.classList.remove('d-none');
                } catch (err) {
                  console.error('An error occurred while rendering the notebook preview.', err);
                  code.textContent = text;
                  pre.classList.remove('d-none');
                }
              } else {
                code.textContent = text;
                pre.classList.remove('d-none');
              }

              // Only show the expand/collapse button if the content is tall
              // enough where scrolling is necessary. This must be done before
              // auto-expansion happens below.
              if (container.scrollHeight > container.clientHeight) {
                expandButton.classList.remove('d-none');
              }

              // Always fully expand notebook previews.
              if (escapedFileName.endsWith('.ipynb')) {
                toggleExpanded(true);
              }
            } else if (type.startsWith('image/')) {
              const url = URL.createObjectURL(blob);
              img.src = url;
              img.onload = () => {
                URL.revokeObjectURL(url);
              };
              img.classList.remove('d-none');
            } else if (type === 'application/pdf') {
              // The submission panel may have been replaced while the file was downloading.
              if (!pdf.isConnected) return;
              pdf.data = URL.createObjectURL(blob);
              pdf.closest('.js-file-preview-pdf-container').classList.remove('d-none');
            } else {
              // We can't preview this file.
              showInfoMessage('Content preview is not available for this type of file.');
            }
            wasOpened = true;
          })
          .catch((err) => {
            console.error(err);
            showErrorMessage('An error occurred while downloading the file.');
          })
          .finally(() => {
            isLoading = false;
          });
      });

      preview.addEventListener('hide.bs.collapse', () => {
        toggleShowPreviewText.textContent = 'Show preview';
      });
    };

    const items = filePreview.querySelectorAll('.js-file-preview-item');
    items.forEach(initializeItem);

    const search = filePreview.querySelector('.js-file-preview-search');
    if (!search) return;

    const list = filePreview.querySelector('.js-file-preview-list');
    const empty = filePreview.querySelector('.js-file-preview-empty');
    const toggle = filePreview.querySelector('.js-file-preview-toggle');
    const limit = items.length;
    const template = items[0].cloneNode(true);
    const files = JSON.parse(search.dataset.fileNames).map((name, index) => ({
      name,
      index,
      item: items[index],
    }));
    let expanded = false;

    function createItem({ name, index }) {
      const item = template.cloneNode(true);
      item.dataset.file = name;
      item.querySelector('.js-file-preview-name').textContent = name;
      const id = `file-preview-contents-${uuid}-${index}`;
      item.querySelector('.file-preview').id = id;
      const button = item.querySelector('[data-bs-toggle="collapse"]');
      button.dataset.bsTarget = `#${id}`;
      button.setAttribute('aria-controls', id);
      initializeItem(item);
      return item;
    }

    // Keep interacted rows connected while filtering so in-flight previews and
    // downloads can finish and the page doesn't revoke the URL of an open PDF.
    const interacted = new WeakSet();
    list.addEventListener('click', (event) => {
      const item = event.target.closest('.js-file-preview-item');
      if (item) interacted.add(item);
    });

    function updateList() {
      const query = search.value.trim().toLowerCase();
      const matches = files.filter(({ name }) => name.toLowerCase().includes(query));
      const visible = new Set(expanded ? matches : matches.slice(0, limit));
      let previous = null;
      for (const file of files) {
        if (!visible.has(file) && !interacted.has(file.item)) {
          file.item?.remove();
          file.item = undefined;
          continue;
        }
        if (!file.item) {
          file.item = createItem(file);
          if (previous) previous.after(file.item);
          else list.prepend(file.item);
        }
        file.item.hidden = !visible.has(file);
        previous = file.item;
      }
      empty.hidden = matches.length > 0;
      toggle.parentElement.hidden = matches.length <= limit;
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.textContent = expanded ? 'Show fewer files' : `Show all ${matches.length} files`;
      return matches;
    }

    search.addEventListener('input', () => {
      expanded = false;
      updateList();
    });
    toggle.addEventListener('click', (event) => {
      expanded = !expanded;
      const matches = updateList();
      if (!expanded) {
        toggle.scrollIntoView({ block: 'nearest' });
      } else if (event.detail === 0) {
        matches[limit].item.querySelector('button').focus();
      }
    });
  }
}
