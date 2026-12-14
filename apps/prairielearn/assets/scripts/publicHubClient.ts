import { onDocumentReady, parseHTML } from '@prairielearn/browser-utils';

onDocumentReady(() => {
  const form = document.querySelector<HTMLFormElement>('#hub-filters');
  const input = document.querySelector<HTMLInputElement>('#hub-search');
  const manualSubmit = document.getElementById('hub-manual-submit');
  const error = document.getElementById('hub-search-error');
  const resultCount = document.getElementById('hub-result-count');
  const results = document.getElementById('hub-results');
  if (!form || !input || !manualSubmit || !error || !resultCount || !results) return;

  const typeCounts = form.querySelectorAll('[data-hub-type-count]');
  let timer: number | undefined;
  let request: AbortController | undefined;

  function cancelSearch() {
    window.clearTimeout(timer);
    request?.abort();
  }

  const updateSearch = async (signal: AbortSignal) => {
    const url = new URL(form.action);
    for (const [name, value] of new FormData(form)) {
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
      const nextTypeCounts = content.querySelectorAll('[data-hub-type-count]');
      if (!nextResults || !nextCount || nextTypeCounts.length !== typeCounts.length) {
        throw new Error('Missing search results');
      }

      history.replaceState(history.state, '', url);
      results.replaceChildren(...nextResults.childNodes);
      resultCount.textContent = nextCount.textContent;
      for (const [index, count] of typeCounts.entries()) {
        count.textContent = nextTypeCounts[index].textContent;
      }
    } catch {
      if (!signal.aborted) {
        error.hidden = false;
        manualSubmit.hidden = false;
      }
    }
  };

  const search = (delay = 0) => {
    cancelSearch();
    error.hidden = true;
    manualSubmit.hidden = true;
    const controller = new AbortController();
    request = controller;
    timer = window.setTimeout(() => void updateSearch(controller.signal), delay);
  };

  const scheduleSearch = () => search(300);
  input.addEventListener('input', (event) => {
    if (!(event instanceof InputEvent && event.isComposing)) scheduleSearch();
  });
  input.addEventListener('compositionstart', cancelSearch);
  input.addEventListener('compositionend', scheduleSearch);
  form.addEventListener('change', (event) => {
    const control = event.target;
    if (
      control instanceof HTMLSelectElement ||
      (control instanceof HTMLInputElement && control.type === 'radio')
    ) {
      search();
    }
  });
  form.addEventListener('submit', (event) => {
    if (manualSubmit.hidden) {
      event.preventDefault();
      search();
    }
  });
  // Keep the native GET form available when JavaScript is unavailable or the live request fails.
  manualSubmit.hidden = true;
});
