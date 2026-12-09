import { ButtonHTMLAttributes, forwardRef } from 'react';
import { cn } from '../../lib/utils';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'outline';
  isDisabled?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'default', isDisabled, disabled, ...props }, ref) => (
    <button
      ref={ref}
      disabled={isDisabled ?? disabled}
      className={cn(
        'px-4 py-2 rounded font-display font-extrabold text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
        variant === 'default' && 'bg-brand-gold text-brand-black hover:opacity-90',
        variant === 'outline' && 'border border-white/30 text-white hover:border-brand-gold hover:text-brand-gold',
        className,
      )}
      {...props}
    />
  ),
);
Button.displayName = 'Button';
