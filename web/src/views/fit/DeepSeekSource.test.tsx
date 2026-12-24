import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api, recipesApi } from '../../lib/api';
import { useConnection } from '../../store/connection';
import Fit from '../Fit';
import { BASALT, LUMEN, VIEW } from '../recipes/fixtures';
import { RecipeCard } from '../recipes/RecipeCard';
import { deepSeekSource, EXL3, EXL3_PLAN, NATIVE } from './deepseekSource';
import { AGENT_DEFAULTS } from './goals';
import * as localModel from './localModel';

const bare = 'DeepSeek-V4.1-Flash-1214';
const query = (name: string) => '/fit?repo=' + encodeURIComponent(name);
const expected = {
  ...AGENT_DEFAULTS, placement: 'tp2',
  launch: { model: EXL3, engine: 'vllm-e23-1214', configuration: 'auto' },
};
const reference = () => screen.getByRole('link', { name: 'Review 1214 EXL3 reference' });

beforeEach(() => {
  window.history.replaceState(null, '', '/fit');
  useConnection.setState({ status: 'live', everLive: true });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  vi.spyOn(recipesApi, 'list').mockResolvedValue(VIEW);
  vi.spyOn(api, 'fitPlan').mockResolvedValue({
    context_limit: 500000, kv_bytes_per_token: null, single_min_bytes: null,
    tp2_min_bytes: null, tp2_issue: null, devices: [], issue: 'No eligible pair',
    recommended: null, options: [],
  });
});

afterEach(() => {
  cleanup();
  const requests = vi.mocked(globalThis.fetch).mock.calls;
  vi.restoreAllMocks();
  useConnection.setState(useConnection.getInitialState());
  window.history.replaceState(null, '', '/');
  // Each test permits only the catalog and planning stubs. Includes checks for accidental
  // public model lookups, recipe launches, benchmark starts and file uploads.
  expect(requests).toEqual([]);
});

describe('DeepSeek 1214 model selection', () => {
  it.each([null, 'DeepSeek-V4.1-Flash-1214-EXL3', 'another/' + bare, EXL3 + '-draft',
    EXL3.replace('1214', '1017'), EXL3 + '@other', NATIVE + '/tree/main', EXL3.replace('k', 'K'),
    'https://other.example/' + EXL3, 'https://huggingface.co/' + EXL3 + '?foo=bar',
  ])('never assigns the reference to a partial or different ID %s', (name) => {
    expect(deepSeekSource(name)).toBeNull();
  });

  it.each([EXL3_PLAN, query(EXL3), query('https://huggingface.co/' + EXL3.toLowerCase() + '/')])(
    'routes the EXL3 link %s to one local plan even in Strict Mode', async (url) => {
      window.history.replaceState(null, '', url);
      render(<StrictMode><Fit /></StrictMode>);
      expect(screen.queryByLabelText('Hugging Face repo')).toBeNull();
      await waitFor(() => { expect(api.fitPlan).toHaveBeenCalledOnce(); });
      expect(vi.mocked(api.fitPlan).mock.calls[0]?.[0]).toEqual(expected);
    },
  );

  it.each([bare, NATIVE.toLowerCase(), 'https://huggingface.co/' + NATIVE])(
    'keeps %s separate from the EXL3 reference until explicitly chosen', async (name) => {
      window.history.replaceState(null, '', query(name));
      render(<Fit />);
      expect(screen.getByText(/original weights are larger/)).toBeVisible();
      expect(screen.getByRole('link', { name: 'Use my engine limits' })).toHaveAttribute('href', '/fit?profile=1');
      expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
      expect(api.fitPlan).not.toHaveBeenCalled();
      fireEvent.click(reference());
      expect(window.location.search).toBe('?deepseek=1214');
      await waitFor(() => { expect(api.fitPlan).toHaveBeenCalledOnce(); });
      expect(vi.mocked(api.fitPlan).mock.calls[0]?.[0]).toEqual(expected);
    },
  );

  it('recognizes typed IDs and Enter, allows a return to the form and offers the reference without a search', async () => {
    render(<Fit />);
    const input = () => screen.getByLabelText('Hugging Face repo');
    fireEvent.change(input(), { target: { value: '  ' + bare + ' ' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(reference()).toBeVisible();
    expect(api.fitPlan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('link', { name: 'Repo or model details' }));
    expect(input()).toHaveValue('');
    expect(screen.getByRole('link', { name: 'DeepSeek 1214 · vLLM' })).toHaveAttribute('href', EXL3_PLAN);
    fireEvent.change(input(), { target: { value: EXL3 } });
    fireEvent.click(screen.getByRole('button', { name: 'Look up' }));
    await waitFor(() => { expect(api.fitPlan).toHaveBeenCalledOnce(); });
    expect(vi.mocked(api.fitPlan).mock.calls[0]?.[0]).toEqual(expected);
  });

  it('routes a Quick fill preset through the same explicit choice', async () => {
    vi.mocked(recipesApi.list).mockResolvedValue({ ...VIEW, recipes: [{ ...LUMEN, models: [NATIVE] }] });
    render(<Fit />);
    fireEvent.click(await screen.findByRole('button', { name: /deepseek-ai/i }));
    expect(reference()).toBeVisible();
    fireEvent.click(screen.getByRole('link', { name: 'Use my engine limits' }));
    expect(screen.getByRole('region', { name: 'Engine limits' })).toBeVisible();
    expect(api.fitPlan).not.toHaveBeenCalled();
  });

  it('keeps the choice visible if a link combines native weights and the EXL3 shortcut', async () => {
    window.history.replaceState(null, '', query(NATIVE) + '&deepseek=1214');
    render(<Fit />);
    expect(await screen.findByText(/original weights are larger/)).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
    expect(api.fitPlan).not.toHaveBeenCalled();
  });

  it.each(['local=1', 'profile=1', 'recipe=missing'])('preserves %s when the URL also contains a reference', async (source) => {
    window.history.replaceState(null, '', EXL3_PLAN + '&repo=' + encodeURIComponent(EXL3) + '&' + source);
    render(<Fit />);
    if (source === 'local=1') expect(screen.getByText(/Open the model files/)).toBeVisible();
    if (source === 'profile=1') expect(screen.getByRole('region', { name: 'Engine limits' })).toBeVisible();
    if (source === 'recipe=missing') expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
    expect(api.fitPlan).not.toHaveBeenCalled();
  });

  it.each([
    ['related', /Check the revision and quantization/],
    ['native', /original weights are larger/],
    ['exl3', /config matches the EXL3 profile/],
  ] as const)('keeps a %s config hint local and unverified', async (hint, message) => {
    const user = userEvent.setup();
    vi.spyOn(localModel, 'inspectDeepSeek').mockResolvedValue(hint);
    const read = vi.spyOn(localModel, 'readLocalModel');
    const file = new File(['private/path/to/model'], 'config.json');
    render(<Fit />);
    await user.upload(screen.getByLabelText('Local model files'), file);
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByText(/Weights and launch settings unverified/)).toBeVisible();
    expect(read).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?local=1');
    expect(document.body.innerHTML).not.toContain('private/path');
    expect(screen.queryByRole('region', { name: 'Coding agent plan' })).toBeNull();
    expect(api.fitPlan).not.toHaveBeenCalled();
    await user.click(reference());
    await waitFor(() => { expect(api.fitPlan).toHaveBeenCalledOnce(); });
    expect(vi.mocked(api.fitPlan).mock.calls[0]?.[0]).toEqual(expected);
  });

  it('ignores stale hints when a later selection completes first', async () => {
    const user = userEvent.setup();
    let finish!: (value: null) => void;
    const pending = new Promise<null>((resolve) => { finish = resolve; });
    const inspect = vi.spyOn(localModel, 'inspectDeepSeek').mockReturnValueOnce(pending).mockResolvedValue('related');
    const read = vi.spyOn(localModel, 'readLocalModel');
    render(<Fit />);
    const picker = screen.getByLabelText('Local model files');
    await user.upload(picker, new File(['first'], 'config.json'));
    await waitFor(() => { expect(inspect).toHaveBeenCalledOnce(); });
    await user.upload(picker, new File(['second'], 'config.json'));
    await screen.findByText(/Check the revision and quantization/);
    await act(async () => { finish(null); await pending; });
    expect(screen.getByText(/Check the revision and quantization/)).toBeVisible();
    expect(read).not.toHaveBeenCalled();
    expect(api.fitPlan).not.toHaveBeenCalled();
  });

  it('links a manifestless reference recipe by owner and repo while keeping Serve blocked', () => {
    const onServe = vi.fn();
    const recipe = { ...BASALT, owner: 'sfxnz', repo: 'DeepSeek-V4.1-Flash-1214-EXL3-2.78bpw-vLLM-2x-DGX-Spark' };
    const { rerender } = render(<RecipeCard recipe={recipe} onServe={onServe} />);
    expect(screen.getByRole('link', { name: 'Review EXL3 reference' })).toHaveAttribute('href', EXL3_PLAN);
    expect(screen.queryByRole('button', { name: /Serve/ })).toBeNull();
    rerender(<RecipeCard recipe={{ ...recipe, owner: 'another-lab' }} onServe={onServe} />);
    expect(screen.queryByRole('link', { name: /reference/ })).toBeNull();
    rerender(<RecipeCard recipe={{ ...recipe, repo: recipe.repo.replace('1214', '1017') }} onServe={onServe} />);
    expect(screen.queryByRole('link', { name: /reference/ })).toBeNull();
    const capacity = {
      ranks: 2, bytes_per_rank: 112 * (2 ** 30), context_tokens: 500000,
      max_sequences: 16, pool_tokens: 1851529, partitions: 1, block_tokens: 1, whole_windows: true,
    };
    rerender(<RecipeCard recipe={{ ...recipe, servable: null, capacity }} onServe={onServe} />);
    expect(screen.getByRole('link', { name: 'Plan agents' })).toHaveAttribute('href', '/fit?recipe=' + recipe.repo);
    expect(screen.queryByRole('link', { name: /reference/ })).toBeNull();
    expect(onServe).not.toHaveBeenCalled();
  });
});
