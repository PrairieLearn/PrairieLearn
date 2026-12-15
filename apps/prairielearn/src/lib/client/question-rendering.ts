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

/** Apply ancestor opacity to a group's composite, rather than to each overlapping layer. */
function drawLayersWithOpacity(layers: DrawingLayer[], surface: HTMLCanvasElement): void {
  interface Group {
    opacity: number;
    children: (Group | DrawingLayer)[];
  }
  const root: Group = { opacity: 1, children: [] };
  const groups = new Map<Element, Group>();
  for (const layer of layers) {
    const ancestors: Element[] = [];
    let ancestor: Element | null = layer;
    while (ancestor) {
      const tree = ancestor.getRootNode();
      ancestor = ancestor.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null);
      if (ancestor && Number(getComputedStyle(ancestor).opacity) !== 1) ancestors.push(ancestor);
    }
    let parent = root;
    for (const element of ancestors.reverse()) {
      let group = groups.get(element);
      if (!group) {
        group = { opacity: Number(getComputedStyle(element).opacity), children: [] };
        groups.set(element, group);
        parent.children.push(group);
      }
      parent = group;
    }
    parent.children.push(layer);
  }

  const draw = (group: Group, target: HTMLCanvasElement) => {
    const context = target.getContext('2d')!;
    for (const child of group.children) {
      if (child instanceof Element) {
        context.globalAlpha = Number(getComputedStyle(child).opacity);
        context.drawImage(child, 0, 0, target.width, target.height);
      } else {
        const composite = document.createElement('canvas');
        composite.width = target.width;
        composite.height = target.height;
        draw(child, composite);
        context.globalAlpha = child.opacity;
        context.drawImage(composite, 0, 0);
      }
    }
  };
  draw(root, surface);
}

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
    // Static elements only participate in z-index ordering when they are flex or grid items.
    let layoutParent = layer.parentElement;
    while (layoutParent && getComputedStyle(layoutParent).display === 'contents') {
      layoutParent = layoutParent.parentElement;
    }
    const parentDisplay = layoutParent ? getComputedStyle(layoutParent).display : '';
    const isFlexOrGridItem = ['flex', 'inline-flex', 'grid', 'inline-grid'].includes(parentDisplay);
    const isPositioned = style.position !== 'static';
    const zIndex = isPositioned || isFlexOrGridItem ? Number(style.zIndex) || 0 : 0;
    const stacksAtZero =
      isPositioned || (isFlexOrGridItem && style.zIndex !== 'auto') || Number(style.opacity) < 1;
    stack.push({ layer, order: zIndex || (stacksAtZero ? 0 : -0.5) });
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
      // A canvas has no layout box when it or an ancestor has display: none.
      // Printing and AI grading intentionally skip these canvases based on screen
      // layout, even if print CSS would reveal them.
      (canvas) => canvas.width > 0 && canvas.height > 0 && canvas.getClientRects().length > 0,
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
      if (combineLayers) {
        surface = document.createElement('canvas');
        const stackCanvases = layers.filter((layer) => layer instanceof HTMLCanvasElement);
        surface.width = Math.max(...stackCanvases.map((layer) => layer.width));
        surface.height = Math.max(...stackCanvases.map((layer) => layer.height));
        if (surface.width * surface.height > maxPixels) {
          throw new Error('Combined canvas exceeds the rendering size limit');
        }
        drawLayersWithOpacity(layers, surface);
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
