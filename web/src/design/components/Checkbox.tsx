import { Check, Minus } from 'lucide-react';
import { useEffect, useId, useRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import './FormControls.css';

export interface CheckboxProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'size'> {
  label: ReactNode;
  hint?: ReactNode;
  indeterminate?: boolean;
}

/** Accessible controlled/uncontrolled checkbox with >= 3:1 border, indeterminate state, and 44px coarse hit area. */
export function Checkbox({
  label,
  hint,
  indeterminate = false,
  id,
  className,
  'aria-describedby': describedBy,
  ref,
  ...rest
}: CheckboxProps) {
  const autoId = useId();
  const hintId = useId();
  const inputId = id ?? autoId;
  const innerRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (innerRef.current) {
      innerRef.current.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  const mergedDescribedBy = [describedBy, hint ? hintId : null].filter(Boolean).join(' ') || undefined;

  return (
    <div className={`ds-checkbox-wrap${rest.disabled ? ' is-disabled' : ''}${className ? ` ${className}` : ''}`}>
      <label htmlFor={inputId} className="ds-checkbox">
        <span className="ds-checkbox__control">
          <input
            {...rest}
            ref={(el) => {
              innerRef.current = el;
              if (el) el.indeterminate = indeterminate;
              if (typeof ref === 'function') ref(el);
              else if (ref) ref.current = el;
            }}
            id={inputId}
            type="checkbox"
            className="ds-checkbox__input"
            aria-describedby={mergedDescribedBy}
          />
          <span className="ds-checkbox__mark ds-checkbox__mark--check" aria-hidden="true">
            <Check strokeWidth={2.75} />
          </span>
          <span className="ds-checkbox__mark ds-checkbox__mark--indeterminate" aria-hidden="true">
            <Minus strokeWidth={2.75} />
          </span>
        </span>
        <span className="ds-checkbox__label">{label}</span>
      </label>
      {hint ? (
        <span id={hintId} className="ds-checkbox__hint">
          {hint}
        </span>
      ) : null}
    </div>
  );
}
