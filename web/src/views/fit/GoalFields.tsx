import type { GoalForm } from './goals';

const fields = [
  ['max_agents', 'Agent limit'],
  ['min_context', 'Minimum context'],
  ['goal_context', 'Target context'],
  ['reply_tokens', 'Reply reserve'],
] as const;

export function GoalFields({ form, set }: { form: GoalForm; set: (next: GoalForm) => void }) {
  return (
    <div className="coding-fields" role="group" aria-label="Coding agent goals">
      {fields.map(([key, title]) => (
        <label key={key}>
          {title}
          <input
            className="input num"
            inputMode={key === 'max_agents' ? 'numeric' : 'text'}
            value={form[key]}
            onChange={(event) => { set({ ...form, [key]: event.target.value }); }}
          />
        </label>
      ))}
    </div>
  );
}
