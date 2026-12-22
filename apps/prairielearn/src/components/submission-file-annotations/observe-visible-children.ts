/** The page and file slots keep their order as their contents load or unmount. */
export function observeVisibleChildren(
  container: Element,
  onChange: (indices: Set<number>) => void,
  options?: IntersectionObserverInit,
) {
  const indices = new Map(Array.from(container.children, (child, index) => [child, index]));
  const visible = new Set<number>();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const index = indices.get(entry.target)!;
      if (entry.isIntersecting) visible.add(index);
      else visible.delete(index);
    }
    onChange(new Set(visible));
  }, options);
  for (const child of indices.keys()) observer.observe(child);
  return () => {
    observer.disconnect();
    // Closing the sidebar must release files that were only visible in its thumbnails.
    onChange(new Set());
  };
}
