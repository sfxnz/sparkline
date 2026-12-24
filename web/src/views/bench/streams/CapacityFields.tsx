import { useId } from 'react';
import { NumberField } from '../../../design/components/NumberField';
import { CAPACITY_LIMITS } from '../../../lib/prefs';
import type { useCapacityEditor } from './capacityTargets';
import './capacityFields.css';

/** The sweep and comparison screens share the same browser-local targets and draft validation. */
export function CapacityFields({ editor }: { editor: ReturnType<typeof useCapacityEditor> }) {
  const id = useId();
  return (
    <div className="strm-capacity__fields">
      {editor.fields.map(({ key, label, unit, text, value }) => {
        const inputId = `${id}-${key}`;
        const [min, max] = CAPACITY_LIMITS[key];
        return (
          <div
            key={key}
            className="strm-capacity__field"
            onBlur={() => { editor.commit(key); }}
            onKeyDownCapture={(e) => {
              if (e.nativeEvent.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
              e.preventDefault();
              if (e.key === 'Enter') editor.commit(key);
              else editor.discard(key);
            }}
          >
            <label htmlFor={inputId}>{label}<span className="visually-hidden"> ({unit})</span></label>
            <NumberField
              id={inputId}
              width="100%"
              value={text}
              unit={unit}
              onChange={(v) => { editor.edit(key, v); }}
              error={value === null ? `Enter a value from ${min} to ${max}.` : undefined}
            />
          </div>
        );
      })}
    </div>
  );
}
