import { InputHTMLAttributes, forwardRef } from 'react';
import { cn } from '../../lib/utils';

// No explicit text/bg color needed here — the global base style in
// index.css already fixes every input to dark text on white background
// (see the white-on-white signature/checkout bug fixed earlier).
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input ref={ref} className={cn('border rounded px-3 py-2 w-full', className)} {...props} />
  ),
);
Input.displayName = 'Input';
