// The element uses the question's import map. Manual grading also works on
// questions without pl-file-preview, so it supplies the same asset URLs directly.
export async function renderNotebook(container, text, assets = {}) {
  const resolve = (name) => assets[name] ?? import.meta.resolve(name);
  const [{ Marked }, { addMathjaxExtension }, { AnsiUp }] = await Promise.all([
    import(resolve('marked')),
    import(resolve('@prairielearn/marked-mathjax')),
    import(resolve('ansi_up')),
    // These browser builds expose window.DOMPurify and window.nb.
    import(resolve('dompurify')),
    import(resolve('notebookjs')),
    window.MathJax.startup.promise,
  ]);

  const marked = new Marked();
  addMathjaxExtension(marked, window.MathJax);
  const nb = window.nb;
  nb.markdown = marked.parse;
  // Undo notebookjs's angle bracket escaping before AnsiUp escapes the text
  // again (https://github.com/jsvine/notebookjs/issues/59).
  nb.ansi = (code) =>
    new AnsiUp().ansi_to_html(code.replaceAll('&gt;', '>').replaceAll('&lt;', '<'));
  nb.sanitizer = (code) => window.DOMPurify.sanitize(code);
  nb.executeJavaScript = false;

  const rendered = nb.parse(JSON.parse(text)).render();
  const styles = new CSSStyleSheet();
  await styles.replace(
    await fetch(resolve('pl-file-preview/notebook.css')).then(
      (res) => (res.ok ? res.text() : ''),
      () => '',
    ),
  );
  const sheets = [styles];
  const mathStyles = window.MathJax.svgStylesheet();
  if (mathStyles) {
    const sheet = new CSSStyleSheet();
    await sheet.replace(mathStyles.textContent);
    sheets.push(sheet);
  }

  const root = container.shadowRoot ?? container.attachShadow({ mode: 'open' });
  root.adoptedStyleSheets = sheets;
  root.replaceChildren(rendered);
  void window.MathJax.typesetPromise(root.children);
}
