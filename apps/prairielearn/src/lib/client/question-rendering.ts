declare global {
  interface Window {
    PrairieLearnAssessmentPrinting?: { waitUntil: (promise: Promise<unknown>) => void };
  }
}

/** Runs before question scripts, including when embedded in a server-rendered page. */
export function initializeQuestionRendering(reportErrors = false): void {
  const promises: Promise<unknown>[] = [];
  window.PrairieLearnAssessmentPrinting = {
    waitUntil(promise) {
      // Keep failures observable until the renderer consumes the registered work.
      void promise.catch(() => undefined);
      promises.push(promise);
    },
  };
  Reflect.set(window, '__PL_PRINT_READINESS_PROMISES__', promises);
  if (reportErrors) {
    window.addEventListener(
      'error',
      (event: Event) => {
        if (event instanceof ErrorEvent) {
          document.documentElement.dataset.printError = event.message;
        } else if (event.target instanceof HTMLScriptElement) {
          document.documentElement.dataset.printError = 'Could not load a question script';
        } else {
          return;
        }
        document.documentElement.dataset.printStatus = 'error';
      },
      { capture: true },
    );
    window.addEventListener('unhandledrejection', (event) => {
      document.documentElement.dataset.printError = String(event.reason);
      document.documentElement.dataset.printStatus = 'error';
    });
  }
}

/** Drain repeatedly because initialization can register more asynchronous drawing work. */
export async function waitForQuestionRendering(): Promise<void> {
  const promises = Reflect.get(window, '__PL_PRINT_READINESS_PROMISES__') as Promise<unknown>[];
  let consumed = 0;
  while (consumed < promises.length) {
    const pending = promises.slice(consumed);
    consumed = promises.length;
    await Promise.all(pending);
  }
}

type DrawingLayer = HTMLCanvasElement | HTMLImageElement;

/** Find aligned layers that share a positioning container, including wrapped canvases. */
function findDrawingLayers(root: ParentNode): Map<HTMLCanvasElement, DrawingLayer[]> {
  const groups = new Map<Element, Map<string, { layer: DrawingLayer; order: number }[]>>();
  for (const layer of root.querySelectorAll<DrawingLayer>('canvas, img')) {
    if (!layer.offsetParent) continue;
    if (layer instanceof HTMLCanvasElement && (!layer.width || !layer.height)) continue;
    if (layer instanceof HTMLImageElement) {
      if (!layer.complete || !layer.naturalWidth || !layer.currentSrc) continue;
      const url = new URL(layer.currentSrc);
      if (url.protocol !== 'data:' && url.origin !== window.location.origin) continue;
    }
    const style = getComputedStyle(layer);
    if (
      style.visibility !== 'visible' ||
      style.opacity === '0' ||
      style.transform !== 'none' ||
      style.filter !== 'none' ||
      style.mixBlendMode !== 'normal' ||
      style.objectFit !== 'fill'
    ) {
      continue;
    }
    const { x, y, width, height } = layer.getBoundingClientRect();
    if (!width || !height) continue;
    const key = JSON.stringify([x, y, width, height]);
    const byBounds = groups.get(layer.offsetParent) ?? new Map();
    groups.set(layer.offsetParent, byBounds);
    const stack = byBounds.get(key) ?? [];
    byBounds.set(key, stack);
    // In a shared positioning container, order ordinary layers before positioned layers at z=0.
    const zIndex = Number(style.zIndex) || 0;
    stack.push({ layer, order: zIndex || (style.position === 'static' ? -0.5 : 0) });
  }

  const result = new Map<HTMLCanvasElement, DrawingLayer[]>();
  for (const byBounds of groups.values()) {
    for (const stack of byBounds.values()) {
      if (stack.length < 2) continue;
      const layers = stack.sort((a, b) => a.order - b.order).map(({ layer }) => layer);
      const canvases = layers.filter((layer) => layer instanceof HTMLCanvasElement);
      if (!canvases.length) continue;
      for (const canvas of canvases) result.set(canvas, layers);
    }
  }
  return result;
}

export function replaceCanvasesWithImages(
  source: HTMLElement,
  {
    maxPixels = Infinity,
    maxTotalBytes = Infinity,
    maxCanvases = Infinity,
    combineLayers = false,
  }: {
    maxPixels?: number;
    maxTotalBytes?: number;
    maxCanvases?: number;
    combineLayers?: boolean;
  } = {},
): void {
  let count = 0;
  let totalBytes = 0;
  const replacements: { layers: DrawingLayer[]; image: HTMLImageElement }[] = [];
  const collect = (root: ParentNode) => {
    const canvases = [...root.querySelectorAll('canvas')].filter(
      (canvas) => canvas.width > 0 && canvas.height > 0,
    );
    for (const canvas of canvases) {
      if (++count > maxCanvases || canvas.width * canvas.height > maxPixels) {
        throw new Error('Canvas exceeds the rendering size limit');
      }
    }

    const stacks = combineLayers && canvases.length ? findDrawingLayers(root) : undefined;
    for (const canvas of canvases) {
      const layers = stacks?.get(canvas) ?? [canvas];
      // The same stack is indexed by every canvas it contains.
      if (layers.find((layer) => layer instanceof HTMLCanvasElement) !== canvas) continue;
      const base = layers[0];
      const image = document.createElement('img');
      image.className = `${base.className} printing-canvas-image`;
      image.id = base.id;
      image.style.cssText = base.style.cssText;
      for (const attribute of [
        'aria-label',
        'aria-labelledby',
        'aria-describedby',
        'aria-description',
        'aria-hidden',
        'role',
      ]) {
        const value = base.getAttribute(attribute);
        if (value !== null) image.setAttribute(attribute, value);
      }
      const labelledBy = base.getAttribute('aria-labelledby');
      const description =
        labelledBy
          ?.split(/\s+/)
          .map(
            (id) =>
              (base.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? '',
          )
          .join(' ')
          .trim() ||
        base.getAttribute('aria-label')?.trim() ||
        (base instanceof HTMLImageElement ? base.alt.trim() : base.textContent.trim());
      if (description) image.alt = description;
      let surface = canvas;
      if (layers.length > 1) {
        surface = document.createElement('canvas');
        const stackCanvases = layers.filter((layer) => layer instanceof HTMLCanvasElement);
        surface.width = Math.max(...stackCanvases.map((layer) => layer.width));
        surface.height = Math.max(...stackCanvases.map((layer) => layer.height));
        if (surface.width * surface.height > maxPixels) {
          throw new Error('Combined canvas exceeds the rendering size limit');
        }
        const context = surface.getContext('2d')!;
        for (const layer of layers) {
          context.globalAlpha = Number(getComputedStyle(layer).opacity);
          context.drawImage(layer, 0, 0, surface.width, surface.height);
        }
      }
      image.src = surface.toDataURL('image/png');
      totalBytes += ((image.src.split(',')[1]?.length ?? 0) * 3) / 4;
      if (totalBytes > maxTotalBytes) {
        throw new Error('Canvas images exceed the rendering size limit');
      }
      const bounds = base.getBoundingClientRect();
      image.width = bounds.width || canvas.width;
      image.height = bounds.height || canvas.height;
      replacements.push({ layers, image });
    }
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) collect(element.shadowRoot);
    }
  };
  collect(source);
  // Capture every surface before changing the layout or detaching a drawing library's canvas.
  for (const { layers, image } of replacements) {
    layers[0].replaceWith(image);
    for (const overlay of layers.slice(1)) overlay.remove();
  }
}
