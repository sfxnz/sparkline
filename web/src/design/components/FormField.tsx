import { CircleAlert } from 'lucide-react';
import { cloneElement, isValidElement, useId, type ReactNode } from 'react';
import './FormControls.css';

export interface FormFieldControlProps {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
  required?: boolean;
}

export interface FormFieldProps {
  id?: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  className?: string;
  children: ReactNode | ((props: FormFieldControlProps) => ReactNode);
}

interface ChildInjectedProps {
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
  required?: boolean;
}

/** Shared form field wrapper wiring label[for], hint/error ids, aria-describedby, and aria-invalid. */
export function FormField({ id, label, hint, error, required, className, children }: FormFieldProps) {
  const autoId = useId();
  const hintId = useId();
  const errId = useId();

  const childEl = typeof children !== 'function' && isValidElement<ChildInjectedProps>(children) ? children : null;
  const fieldId = id ?? childEl?.props.id ?? autoId;
  const childDescribed = childEl?.props['aria-describedby'];
  const describedBy = [childDescribed, hint ? hintId : null, error ? errId : null].filter(Boolean).join(' ') || undefined;

  let control: ReactNode;
  if (typeof children === 'function') {
    control = children({
      id: fieldId,
      'aria-describedby': describedBy,
      'aria-invalid': error ? true : undefined,
      required,
    });
  } else if (childEl) {
    const nextProps: ChildInjectedProps = {
      id: fieldId,
      'aria-describedby': describedBy,
      ...(error ? { 'aria-invalid': true } : {}),
      ...(required ? { required: true } : {}),
    };
    control = cloneElement(childEl, nextProps);
  } else {
    control = children;
  }

  return (
    <div className={`ds-formfield${className ? ` ${className}` : ''}`}>
      <label htmlFor={fieldId} className="ds-formfield__label">
        <span>{label}</span>
        {required ? (
          <>
            <span className="ds-formfield__req" aria-hidden="true">*</span>
            <span className="visually-hidden"> (required)</span>
          </>
        ) : null}
      </label>
      <div className="ds-formfield__control">{control}</div>
      {hint ? (
        <p id={hintId} className="ds-formfield__hint">
          {hint}
        </p>
      ) : null}
      {error ? (
        <p id={errId} className="ds-error" role="alert">
          <CircleAlert aria-hidden="true" />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}
