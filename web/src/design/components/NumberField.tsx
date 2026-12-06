import { CircleAlert } from 'lucide-react';
import { useId } from 'react';
import './FormControls.css';

export interface NumberFieldProps {
  value: string;
  onChange: (text: string) => void;
  unit?: string;
  /** Accessible name (visible label elsewhere: pass labelledBy). */
  label?: string;
  labelledBy?: string;
  error?: string;
  width?: string;
  id?: string;
  describedBy?: string;
}

/** Decimal text field with an inline unit and an inline error linked by aria-describedby. */
export function NumberField({ value, onChange, unit, label, labelledBy, error, width = '7.5rem', id, describedBy }: NumberFieldProps) {
  const errId = useId();
  const described = [describedBy, error ? errId : null].filter(Boolean).join(' ') || undefined;
  return (
    <span className="ds-numfield">
      <span className={`ds-field${unit ? ' ds-field--unit' : ''}`} style={{ width }}>
        <input
          id={id}
          className="input"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          aria-label={labelledBy ? undefined : label}
          aria-labelledby={labelledBy}
          aria-invalid={error ? true : undefined}
          aria-describedby={described}
          style={unit ? { paddingInlineEnd: `calc(${unit.length}ch + 1.25rem)` } : undefined}
          onChange={(e) => { onChange(e.target.value); }}
        />
        {unit ? <span className="ds-field__unit" aria-hidden="true">{unit}</span> : null}
      </span>
      {error ? (
        <span id={errId} className="ds-error">
          <CircleAlert aria-hidden="true" />
          {error}
        </span>
      ) : null}
    </span>
  );
}
