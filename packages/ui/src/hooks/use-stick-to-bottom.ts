import { useCallback, useState } from 'react';

/** How close to the bottom counts as there, allowing for fractional scroll positions. */
const AT_BOTTOM_PX = 2;
/** How close to the bottom hides a "scroll to bottom" button. */
const NEAR_BOTTOM_PX = 70;

const distanceFromBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight;

/**
 * Whether something between `target` and `scroller` would scroll up instead of `scroller`, such as
 * a long code block.
 */
function innerScrollsUp(target: EventTarget | null, scroller: HTMLElement) {
  for (let el = target instanceof Element ? target : null; el && el !== scroller;) {
    if (el.scrollTop > 0 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return true;
    el = el.parentElement;
  }
  return false;
}

const isEditable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

/**
 * Keeps a scrolling area at its bottom as its content grows, such as a chat while a reply streams
 * in. It stops following when the user scrolls up or opens or closes a section in the area (a
 * control with `aria-expanded`), so what they are reading stays put, and follows again once they
 * scroll back to the bottom.
 *
 * It scrolls in a `ResizeObserver` callback, which runs after layout and before paint, so new
 * content is never painted below the fold first. It watches the scrolling area as well as the
 * content, so the area getting shorter keeps the bottom in view too. While a pointer is held in the
 * area, selecting text or dragging the scrollbar, it waits and catches up on release.
 */
export function useStickToBottom() {
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [state] = useState(() => ({
    scroller: null as HTMLElement | null,
    following: true,
    lastScrollTop: 0,
    /** A press in the area, which may be selecting text or dragging the scrollbar. */
    pressed: false,
  }));

  const onResize = useCallback(() => {
    const { scroller } = state;
    if (!scroller) return;
    // Content that fits leaves nothing out of view, and no scroll event to follow again from.
    if (scroller.scrollHeight <= scroller.clientHeight) state.following = true;
    if (state.following && !state.pressed) {
      scroller.scrollTop = scroller.scrollHeight;
      state.lastScrollTop = scroller.scrollTop;
    }
    setIsAtBottom(distanceFromBottom(scroller) <= NEAR_BOTTOM_PX);
  }, [state]);

  const scrollRef = useCallback(
    (scroller: HTMLElement | null) => {
      if (!scroller) return;
      Object.assign(state, { scroller, following: true, lastScrollTop: 0, pressed: false });
      const onScroll = () => {
        if (distanceFromBottom(scroller) <= AT_BOTTOM_PX) {
          state.following = true;
        } else if (scroller.scrollTop < state.lastScrollTop) {
          // Content getting shorter also lowers `scrollTop`, but leaves the area at its bottom.
          state.following = false;
        }
        state.lastScrollTop = scroller.scrollTop;
        setIsAtBottom(distanceFromBottom(scroller) <= NEAR_BOTTOM_PX);
      };
      // Content growing before the scroll event arrives would pin the area back down, so a wheel
      // or key that scrolls up stops following as it happens.
      const scrollsUp = (target: EventTarget | null) =>
        scroller.scrollHeight > scroller.clientHeight && !innerScrollsUp(target, scroller);
      const onWheel = (event: WheelEvent) => {
        if (event.deltaY < 0 && !event.ctrlKey && scrollsUp(event.target)) {
          state.following = false;
        }
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (
          ['ArrowUp', 'PageUp', 'Home'].includes(event.key) &&
          !isEditable(event.target) &&
          scrollsUp(event.target)
        ) {
          state.following = false;
        }
      };
      const onClick = (event: MouseEvent) => {
        if (event.target instanceof Element && event.target.closest('[aria-expanded]')) {
          state.following = false;
        }
      };
      const onPointerDown = () => {
        state.pressed = true;
      };
      const onRelease = () => {
        if (!state.pressed) return;
        state.pressed = false;
        onResize();
      };
      // A touch that turns into a pan cancels its pointer as scrolling begins. Catching up then
      // would pull the area down under the user's finger, so its scroll events decide instead.
      const onCancel = () => {
        state.pressed = false;
      };
      const observer = new ResizeObserver(onResize);
      scroller.addEventListener('scroll', onScroll, { passive: true });
      scroller.addEventListener('wheel', onWheel, { passive: true });
      scroller.addEventListener('keydown', onKeyDown);
      // Capture runs before the section opens, so its growth is not followed.
      scroller.addEventListener('click', onClick, { capture: true });
      scroller.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('pointerup', onRelease);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onRelease);
      observer.observe(scroller);
      return () => {
        state.scroller = null;
        observer.disconnect();
        scroller.removeEventListener('scroll', onScroll);
        scroller.removeEventListener('wheel', onWheel);
        scroller.removeEventListener('keydown', onKeyDown);
        scroller.removeEventListener('click', onClick, { capture: true });
        scroller.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('pointerup', onRelease);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onRelease);
      };
    },
    [state, onResize],
  );

  const contentRef = useCallback(
    (content: HTMLElement | null) => {
      if (!content) return;
      const observer = new ResizeObserver(onResize);
      observer.observe(content);
      return () => observer.disconnect();
    },
    [onResize],
  );

  /** Scrolls to the bottom and follows the content from there. */
  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'smooth') => {
      state.following = true;
      state.scroller?.scrollTo({ top: state.scroller.scrollHeight, behavior });
    },
    [state],
  );

  return { scrollRef, contentRef, isAtBottom, scrollToBottom };
}
