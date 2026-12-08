import { onDocumentReady, parseHTML } from '@prairielearn/browser-utils';

onDocumentReady(() => {
  const form = document.querySelector<HTMLFormElement>('#hub-filters');
  const input = document.querySelector<HTMLInputElement>('#hub-search');
  const submit = document.querySelector<HTMLButtonElement>('#hub-search-submit');
  const error = document.getElementById('hub-search-error');
  const resultCount = document.getElementById('hub-result-count');
  const results = document.getElementById('hub-results');
  if (!form || !input || !submit || !error || !resultCount || !results) return;

  const typeButtonSelector = 'button[name="type"][aria-pressed]';
  const typeButtons = form.querySelectorAll(typeButtonSelector);
  let timer: number | undefined;
  let request: AbortController | undefined;

  function cancelSearch() {
    window.clearTimeout(timer);
    request?.abort();
  }

  const updateSearch = async (signal: AbortSignal) => {
    const url = new URL(form.action);
    for (const [name, value] of new FormData(form, submit)) {
      if (typeof value === 'string' && value) url.searchParams.set(name, value);
    }

    try {
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`Search failed with status ${response.status}`);
      const content = parseHTML(document, await response.text());
      signal.throwIfAborted();

      // Reuse the normal GET page and update only the results and counts so focus stays in place.
      const nextResults = content.getElementById('hub-results');
      const nextCount = content.getElementById('hub-result-count');
      const nextTypeButtons = content.querySelectorAll(typeButtonSelector);
      if (!nextResults || !nextCount || nextTypeButtons.length !== typeButtons.length) {
        throw new Error('Missing search results');
      }

      history.replaceState(history.state, '', url);
      results.replaceChildren(...nextResults.childNodes);
      resultCount.textContent = nextCount.textContent;
      for (const [index, button] of typeButtons.entries()) {
        button.textContent = nextTypeButtons[index].textContent;
      }
    } catch {
      if (!signal.aborted) error.hidden = false;
    }
  };

  const scheduleSearch = () => {
    cancelSearch();
    error.hidden = true;
    const controller = new AbortController();
    request = controller;
    timer = window.setTimeout(() => void updateSearch(controller.signal), 300);
  };

  input.addEventListener('input', (event) => {
    if (!(event instanceof InputEvent && event.isComposing)) scheduleSearch();
  });
  input.addEventListener('compositionstart', cancelSearch);
  input.addEventListener('compositionend', scheduleSearch);
  form.addEventListener('submit', cancelSearch);
});
