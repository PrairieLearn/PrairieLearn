import { useEffect, useRef } from 'react';

import { ScoutIcon } from './ScoutIcon.js';

export function AnimatedScout({ draftLength }: { draftLength: number }) {
  const ref = useRef<HTMLDivElement>(null);

  // Only the welcome screen tracks the pointer. Move the SVG layers without re-rendering chat.
  useEffect(() => {
    const node = ref.current!;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    function reset() {
      node.style.removeProperty('--look-x');
      node.style.removeProperty('--look-y');
    }
    function follow(event: PointerEvent) {
      if (motion.matches || event.pointerType === 'touch') return;
      const rect = node.getBoundingClientRect();
      // Round to subpixel steps so distant pointer movements don't restart the SVG transitions.
      const x = Math.tanh((event.clientX - rect.left - rect.width / 2) / 200);
      const y = Math.tanh((event.clientY - rect.top - rect.height / 2) / 175);
      node.style.setProperty('--look-x', x.toFixed(2));
      node.style.setProperty('--look-y', y.toFixed(2));
    }
    window.addEventListener('pointermove', follow, { passive: true });
    document.addEventListener('pointerleave', reset);
    motion.addEventListener('change', reset);
    return () => {
      window.removeEventListener('pointermove', follow);
      document.removeEventListener('pointerleave', reset);
      motion.removeEventListener('change', reset);
    };
  }, []);

  return (
    <div ref={ref} className="course-agent-welcome-icon mx-auto mb-3" aria-hidden="true">
      <ScoutIcon size={96} draftLength={draftLength} />
    </div>
  );
}
