import * as cheerio from 'cheerio';
import { type Element, isTag, isText } from 'domhandler';

import { formatHtmlWithPrettier } from '../../../lib/prettier.js';

// https://mimesniff.spec.whatwg.org/#javascript-mime-type
const JAVASCRIPT_MIME_TYPES = new Set([
  'application/ecmascript',
  'application/javascript',
  'application/x-ecmascript',
  'application/x-javascript',
  'text/ecmascript',
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'text/jscript',
  'text/livescript',
  'text/x-ecmascript',
  'text/x-javascript',
]);

/** Checks script types without trying to infer what their JavaScript does. */
export function hasExecutableScript($: cheerio.CheerioAPI): boolean {
  return $('script')
    .toArray()
    .some((script) => {
      const type = ($(script).attr('type') ?? '').trim().toLowerCase();
      return type === '' || type === 'module' || JAVASCRIPT_MIME_TYPES.has(type);
    });
}

/**
 * These attributes are chosen to be preserved because they can influence the
 * interpretation of both the correct answer and a submitted response. Specifically,
 * they're relevant in questions where instructors ask students to highlight text
 * or change its color in `<pl-rich-text-editor>`.
 */
const PRESERVED_STYLE_PROPERTIES = new Set(['color', 'background-color']);

const ESCAPED_PRESERVED_STYLE_PROPERTIES = Array.from(PRESERVED_STYLE_PROPERTIES, (property) => {
  // @ts-expect-error -- https://github.com/microsoft/TypeScript/issues/61321
  return RegExp.escape(property);
});

const PRESERVED_STYLE_PROPERTY_REGEX = new RegExp(
  String.raw`(?:^|;)\s*(?:${ESCAPED_PRESERVED_STYLE_PROPERTIES.join('|')})\s*:`,
  'i',
);

/**
 * Strips the style attribute from an element, preserving only
 * color and background-color.
 */
function stripStyleAttribute($: cheerio.CheerioAPI, el: Element): void {
  if (!Object.hasOwn(el.attribs, 'style')) {
    return;
  }

  const styleAttribute = el.attribs.style;
  if (!styleAttribute) {
    delete el.attribs.style;
    return;
  }

  // Fast path: skip style parsing entirely when we know no preserved
  // property name can be present.
  if (!PRESERVED_STYLE_PROPERTY_REGEX.test(styleAttribute)) {
    delete el.attribs.style;
    return;
  }

  const parsedStyle = $(el).prop('style');
  if (!parsedStyle || typeof parsedStyle !== 'object' || typeof parsedStyle.length !== 'number') {
    delete el.attribs.style;
    return;
  }

  const preservedDeclarations = new Map<string, string>();

  const propertyNames = Array.from({ length: parsedStyle.length }, (_, i) => parsedStyle[i]);
  for (const rawPropertyName of propertyNames) {
    if (typeof rawPropertyName !== 'string') continue;

    const propertyName = rawPropertyName.trim().toLowerCase();
    if (!PRESERVED_STYLE_PROPERTIES.has(propertyName)) continue;

    const rawPropertyValue = parsedStyle[rawPropertyName];
    if (typeof rawPropertyValue !== 'string') continue;

    const propertyValue = rawPropertyValue.trim();
    if (!propertyValue) continue;

    preservedDeclarations.set(propertyName, propertyValue);
  }

  if (preservedDeclarations.size === 0) {
    delete el.attribs.style;
    return;
  }

  // `prop('style')` gives us a parsed style object, but no companion serializer.
  // Manual serialization is safe here because the property names come from a
  // fixed allowlist and values come from Cheerio's parser.
  el.attribs.style = Array.from(
    preservedDeclarations.entries(),
    ([propertyName, propertyValue]) => `${propertyName}: ${propertyValue}`,
  ).join('; ');
}

function stripBootstrapAttributes(el: Element): void {
  for (const name of Object.keys(el.attribs)) {
    if (name.startsWith('data-bs-')) {
      delete el.attribs[name];
    }
  }
}

/**
 * Processes rendered question HTML to make it suitable for AI grading.
 * This includes removing scripts/stylesheets and attributes that aren't
 * relevant to grading.
 */
export async function stripHtmlForAiGrading(
  html: string,
  { showCanvasPlaceholders = false }: { showCanvasPlaceholders?: boolean } = {},
) {
  const $ = cheerio.load(html, null, false);

  $('[aria-hidden="true"]').remove();
  if (showCanvasPlaceholders) {
    const hasDrawing = $('canvas').length > 0;
    const hasScript = hasExecutableScript($);
    const placeholder =
      'Canvas drawing omitted from preview. The drawing will be included as an image during AI grading.';
    $('canvas').replaceWith(placeholder);
    if (!hasDrawing && hasScript) {
      $.root().append('<p>JavaScript-generated drawings may not appear in this preview.</p>');
    }
  }

  // Remove elements that are guaranteed to be irrelevant to grading.
  $('script').remove();
  $('style').remove();
  $('link').remove();
  $('noscript').remove();
  $('svg').remove();

  // Filter out more irrelevant elements/attributes.
  $('*').each((_, el) => {
    if (!isTag(el)) return;

    delete el.attribs.id;
    delete el.attribs.class;
    stripStyleAttribute($, el);
    stripBootstrapAttributes(el);
  });

  // Remove elements that have neither text content nor images.
  $('*').each((_, el) => {
    if (!isTag(el)) return;
    if (el.name !== 'img' && $(el).text().trim() === '' && $(el).find('img').length === 0) {
      $(el).remove();
    }
  });

  // Nested plain divs add no grouping or grading context.
  for (const el of $('div').toArray().reverse()) {
    if (Object.keys(el.attribs).length > 0) continue;
    const contents = $(el)
      .contents()
      .toArray()
      .filter((node) => !isText(node) || node.data.trim() !== '');
    if (contents.length === 1 && isTag(contents[0]) && contents[0].name === 'div') {
      $(el).replaceWith($(el).contents());
    }
  }

  const result = $.html();
  if (result.length > 10000) {
    // Prevent denial of service attacks by skipping Prettier formatting
    // if the HTML is too large. 10,000 characters was chosen arbitrarily.
    return result.trim();
  }

  return (await formatHtmlWithPrettier(result)).trim();
}
