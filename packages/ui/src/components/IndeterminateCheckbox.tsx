import { type InputHTMLAttributes, useEffect, useRef } from 'react';

export interface IndeterminateCheckboxProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type'
> {
  indeterminate: boolean;
}

export function IndeterminateCheckbox({ indeterminate, ...props }: IndeterminateCheckboxProps) {
  const checkboxRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (checkboxRef.current) {
      checkboxRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  // Checkboxes are typically controlled by React state. Without `autoComplete="off"`,
  // the browser can restore a stale checked state on back/forward navigation or
  // tab restore that doesn't match the hydrated React state.
  return <input ref={checkboxRef} type="checkbox" autoComplete="off" {...props} />;
}
