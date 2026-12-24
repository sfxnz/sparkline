import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { hasUnsavedChanges } from '../../store/ui';
import { ConfigureDialog } from './ConfigureDialog';
import { LLM } from './fixtures';
import { requestPlan, runModeFor, VALIDATION_MIN, workloadFor } from './llmWorkload';
import { defaultParams } from './model';
import { LLM_SPEC } from './streams/fixtures';

// The merged console catalog permits several agents to issue the same workload in parallel.
const spec = {
  ...LLM_SPEC,
  max_nodes: null,
  params: [
    ...LLM_SPEC.params,
    { name: 'api', label: 'API', type: 'enum' as const, default: 'chat', min: null, max: null, choices: ['chat', 'completions'], unit: null, help: null },
  ],
};
const inputs = { base_url: 'http://127.0.0.1:8164', model: 'local/Test-1', api: 'completions' };
const configure = (initialParams = {}, initialNodes = ['spark2']) => {
  const onRun = vi.fn();
  render(<ConfigureDialog
    spec={spec} open initialParams={{ ...inputs, ...initialParams }} initialNodes={initialNodes}
    origin="test/recipe at commit abc1234" onRun={onRun} onClose={() => undefined}
  />);
  return onRun;
};
const change = (label: string, value: string) => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
const review = () => { fireEvent.click(screen.getByRole('button', { name: /Review & run/ })); };

describe('LLM request planning', () => {
  const values = defaultParams(spec);
  it('counts full waves even when the final level is not a power of two', () => {
    expect(requestPlan({ ...values, concurrency: 24, sweep: true })).toMatchObject({
      levels: [1, 2, 4, 8, 16, 24], total: 72, extraWave: true, maxOutput: 72 * 128, limited: true,
    });
    expect(requestPlan({ ...values, concurrency: 24 })).toMatchObject({ levels: [24], total: 24, extraWave: true });
  });

  it('distinguishes the planned validation sample count from a quick estimate', () => {
    expect(requestPlan({ ...values, requests: VALIDATION_MIN - 1 })?.limited).toBe(true);
    expect(requestPlan({ ...values, requests: VALIDATION_MIN })?.limited).toBe(false);
    expect(requestPlan(defaultParams(LLM))).toBeNull();
  });

  it('labels only exact preset matches for stored runs and editable fields', () => {
    expect(workloadFor({ ...values, sweep: true, concurrency: 8 })?.label).toBe('Interactive chat');
    expect(workloadFor({ ...values, sweep: true, concurrency: '8' })?.label).toBe('Interactive chat');
    expect(workloadFor({ ...values, sweep: 'true', concurrency: 8 })).toBeUndefined();
    expect(workloadFor({ ...values, sweep: true, concurrency: 8, prompt_tokens: 513 })).toBeUndefined();
    expect(runModeFor(8)).toBe('Quick estimate');
    expect(runModeFor('128')).toBe('Validation');
    expect(runModeFor(100)).toBeNull();
    expect(runModeFor(null)).toBeNull();
  });
});

describe('Inference workload configuration', () => {
  const mixed = {
    ...spec,
    prompt_tokens_max: { spark1: 65_536, spark2: 262_144 },
    params: spec.params.map((p) => p.name === 'prompt_tokens' ? { ...p, max: 262_144 } : p),
  };

  it('checks all selected clients without truncating long prompts when the selection changes', () => {
    const onRun = vi.fn();
    render(<ConfigureDialog
      spec={mixed} open initialParams={{ ...inputs, prompt_tokens: 131_072 }} initialNodes={['spark2']}
      onRun={onRun} onClose={() => undefined}
    />);
    const prompt = screen.getByLabelText('Prompt length');
    const olderClient = screen.getByRole('checkbox', { name: /spark1/ });
    expect(prompt).toHaveAccessibleDescription(/16–262144 tokens/);
    fireEvent.click(olderClient);
    expect(prompt).toHaveAccessibleDescription(/deselect spark1.*16–65536 tokens/);
    expect(prompt).toHaveValue('131072');
    review();
    expect(prompt).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Run benchmark' })).toBeNull();
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.click(olderClient);
    review();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(onRun).toHaveBeenCalledWith(['spark2'], expect.objectContaining({ prompt_tokens: 131_072 }), {});
  });

  it('blocks confirmation after a client reconnects with a lower limit and accepts its exact new limit', () => {
    const onRun = vi.fn();
    const props = {
      open: true, initialParams: { ...inputs, prompt_tokens: 65_537 }, initialNodes: ['spark2'],
      onRun, onClose: () => undefined,
    };
    const { rerender } = render(<ConfigureDialog {...props} spec={mixed} />);
    review();
    const confirm = screen.getByRole('button', { name: 'Run benchmark' });
    expect(confirm).toBeEnabled();
    rerender(<ConfigureDialog {...props} spec={{ ...mixed, prompt_tokens_max: { spark2: 65_536 } }} />);
    expect(confirm).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('The prompt limit changed.');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    change('Prompt length', '65536');
    review();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(onRun).toHaveBeenCalledWith(['spark2'], expect.objectContaining({ prompt_tokens: 65_536 }), {});
  });

  it.each([
    ['chat', 'Interactive chat', 512, 128, 8, 32],
    ['coding', 'Short code prompt', 4096, 512, 4, 24],
    ['long', 'Long context', 16384, 128, 4, 24],
    ['batch', 'Batch', 512, 256, 32, 80],
  ] as const)('sets the %s shape only, keeps the target and requires confirmation', (id, label, prompt, output, streams, total) => {
    const onRun = configure();
    expect(screen.getByLabelText('Workload preset')).toHaveDisplayValue('Custom');
    expect(screen.getByLabelText('Run mode')).toHaveDisplayValue('Quick estimate · 8');
    expect(screen.getByText('Opened from test/recipe at commit abc1234')).toBeInTheDocument();
    change('Workload preset', id);
    expect(hasUnsavedChanges()).toBe(true);
    expect(screen.getByLabelText('Workload preset')).toHaveDisplayValue(label);
    expect(screen.getByLabelText('Prompt length')).toHaveValue(String(prompt));
    expect(screen.getByLabelText('Output length')).toHaveValue(String(output));
    expect(screen.getByLabelText('Concurrency')).toHaveValue(String(streams));
    expect(screen.getByRole('switch', { name: 'Sweep concurrency' })).toBeChecked();
    expect(screen.getByText(new RegExp(`^${total} requests ·`))).toBeInTheDocument();
    if (id === 'long') expect(screen.getByText(/context window/)).toBeInTheDocument();
    if (id === 'batch') expect(screen.getByText(/at least one request per stream/)).toBeInTheDocument();
    review();
    expect(screen.getByText('Opened from test/recipe at commit abc1234')).toBeInTheDocument();
    expect(screen.getByText(`${label} · Quick estimate`)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Benchmark review' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByText(new RegExp(`^${total} requests ·`))).toBeInTheDocument();
    expect(screen.getByText(inputs.base_url)).toBeInTheDocument();
    expect(screen.getByText(inputs.model)).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(onRun).toHaveBeenCalledWith(['spark2'], {
      ...inputs, requests: 8, prompt_tokens: prompt, max_tokens: output, concurrency: streams, sweep: true,
    }, {});
  });

  it('preserves a handoff while switching run modes and handling multiple clients', () => {
    const onRun = configure({ concurrency: 8, sweep: true });
    expect(screen.getByLabelText('Workload preset')).toHaveDisplayValue('Interactive chat');
    expect(screen.getByText(/Small samples/)).toBeInTheDocument();
    change('Run mode', '128');
    expect(screen.getByLabelText('Requests')).toHaveValue('128');
    expect(screen.getByText('512 requests · 1, 2, 4, 8 streams')).toBeInTheDocument();
    expect(screen.queryByText(/Small samples/)).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /spark1/ }));
    expect(screen.getByText('1,024 requests · 1, 2, 4, 8 streams per node')).toBeInTheDocument();
    expect(screen.getByText(/Each of 2 nodes sends 512 requests/)).toBeInTheDocument();
    expect(screen.getByText(/131,072 output tokens in total/)).toBeInTheDocument();
    review();
    expect(screen.getByText('1,024 requests · 1, 2, 4, 8 streams per node')).toBeInTheDocument();
    expect(screen.getByText('Interactive chat · Validation')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByLabelText('Run mode')).toHaveDisplayValue('Validation · 128');
    change('Run mode', '8');
    expect(screen.getByText('64 requests · 1, 2, 4, 8 streams per node')).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('reflects manual changes without overwriting custom counts or showing misleading estimates', () => {
    const onRun = configure({ requests: 200, concurrency: 8, sweep: true });
    expect(screen.getByLabelText('Run mode')).toHaveDisplayValue('Custom');
    change('Workload preset', 'batch');
    expect(screen.getByLabelText('Requests')).toHaveValue('200');
    change('Output length', '1');
    expect(screen.getByText(/Decode speed requires/)).toBeInTheDocument();
    expect(screen.getByLabelText('Workload preset')).toHaveDisplayValue('Custom');
    change('Requests', '513');
    expect(screen.getByText(/Complete the parameters/)).toBeInTheDocument();
    expect(screen.queryByText(/output tokens in total/)).toBeNull();
    review();
    expect(screen.getByLabelText('Requests')).toHaveFocus();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('requires an explicit choice if one of the previous agents is gone', () => {
    const onRun = configure({}, ['spark1', 'missing']);
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot run on missing');
    for (const option of screen.getAllByRole('checkbox')) expect(option).not.toBeChecked();
    review();
    expect(screen.queryByRole('button', { name: 'Run benchmark' })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /spark2/ }));
    expect(screen.queryByRole('alert')).toBeNull();
    review();
    expect(screen.getByText('Runs LLM inference on spark2.')).toBeInTheDocument();
    expect(onRun).not.toHaveBeenCalled();
  });

  it('keeps catalogs without sweep support usable and hides unsupported controls', () => {
    render(<ConfigureDialog spec={LLM} open onRun={() => undefined} onClose={() => undefined} />);
    expect(screen.queryByLabelText('Workload preset')).toBeNull();
    expect(screen.queryByLabelText('Run mode')).toBeNull();
    review();
    expect(screen.getByRole('button', { name: 'Run benchmark' })).toBeEnabled();
  });
});
