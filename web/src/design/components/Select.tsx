import { ChevronsUpDown } from 'lucide-react';
import type { ComponentPropsWithoutRef } from 'react';
import './FormControls.css';

export type SelectProps = Omit<ComponentPropsWithoutRef<'select'>, 'size'> & { size?: 'sm' | 'md' };

/** Native <select> (best keyboard + screen-reader support) dressed to match the design system. */
export function Select({ className, size = 'md', ...rest }: SelectProps) {
  return (
    <span className={`ds-select ds-select--${size}${className ? ` ${className}` : ''}`}>
      <select {...rest} />
      <ChevronsUpDown className="ds-select__icon" aria-hidden="true" />
    </span>
  );
}
