import { type RefObject, useEffect } from 'react';

/**
 * Keeps a table's header row at the top of the screen while the rest of the
 * table scrolls past. `position: sticky` can't do this when the table sits in
 * a horizontally scrolling wrapper like `.table-responsive`, because the
 * wrapper then also becomes the vertical scroll container that the header
 * sticks to. Instead, the header is shifted down by however far the table has
 * scrolled above the top of the page's scroll container.
 */
export function useStickyTableHead(headRef: RefObject<HTMLTableSectionElement | null>) {
  useEffect(() => {
    const head = headRef.current;
    const table = head?.closest('table');
    if (!head || !table) return;

    // The nearest ancestor that scrolls vertically. The table's own wrapper
    // only scrolls sideways, and which pane scrolls depends on the layout.
    const findScroller = () => {
      for (let el = table.parentElement; el; el = el.parentElement) {
        if (
          /auto|scroll/.test(getComputedStyle(el).overflowY) &&
          el.scrollHeight > el.clientHeight
        ) {
          return el;
        }
      }
      return null;
    };

    const update = () => {
      const top = findScroller()?.getBoundingClientRect().top ?? 0;
      const tableRect = table.getBoundingClientRect();
      const offset = Math.min(top - tableRect.top, tableRect.height - head.offsetHeight);
      head.style.transform = offset > 0 ? `translateY(${offset}px)` : '';
    };

    update();
    // Capture scrolls of every ancestor, since the page and the grading
    // page's question pane can each be the one that scrolls.
    window.addEventListener('scroll', update, { capture: true, passive: true });
    window.addEventListener('resize', update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(table);
    return () => {
      window.removeEventListener('scroll', update, { capture: true });
      window.removeEventListener('resize', update);
      observer.disconnect();
      head.style.transform = '';
    };
  }, [headRef]);
}
