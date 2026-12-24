import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sample } from '../../lib/types';
import { useCluster } from '../../store/cluster';
import { useConnection } from '../../store/connection';
import { liveStore } from '../../store/live';
import { dispatch } from '../../store/session';
import { useServes } from '../../store/serve';
import sampleJson from '../../test/fixtures/sample.json';
import Recipes from '../Recipes';
import { ServePanel } from './ServePanel';
import { BASALT, BLOCKED, LUMEN, NEW_SHA, nodeState, preflight, QUARTZ, RATE_LIMITED, serve, SHA, VIEW, WARNING } from './fixtures';
import { commandText, recentEndedServes, serveAddress, shownServes, swapAssignmentRank } from './model';

type Answer = { status?: number; body: unknown } | Promise<never>;
type Routes = Record<string, Answer | (() => Answer)>;

const PENDING = new Promise<never>(() => undefined);
const problem = (status: number, message: string, cause = '', fix = '') => ({ status, body: { problem: { message, cause, fix } } });

/** A console that answers "<METHOD> <path>" from `routes` (404 otherwise). Returns the requests it was sent. */
function consoleWith(routes: Routes) {
  const calls: { key: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    calls.push({ key, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const route = routes[key] ?? { status: 404, body: {} };
    const answer = typeof route === 'function' ? route() : route;
    if (answer instanceof Promise) return answer;
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } }));
  }));
  return calls;
}

const LIST = { 'GET /api/v1/recipes': { body: VIEW }, 'GET /api/v1/serves': { body: [] } };
const PREFLIGHT = `GET /api/v1/recipes/${QUARTZ.repo}/preflight`;

const card = (name: string) => screen.findByRole('article', { name });
async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: 'Serve Quartz 70B' }));
  return screen.getByRole('dialog', { name: 'Serve Quartz 70B' });
}
const startButton = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Start serving' });

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn()); // jsdom has none
});
afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  useCluster.setState({ cluster: null, order: [], nodes: {} });
  useServes.setState({ serves: {} });
  useConnection.setState({ status: 'connecting', everLive: false });
});

describe('the recipe list', () => {
  it('exposes a semantic <h1> heading', async () => {
    consoleWith(LIST);
    render(<Recipes />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Recipes' })).toBeInTheDocument();
  });
  it('says it is loading, then shows what each recipe serves and needs, with a link to its repository', async () => {
    consoleWith(LIST);
    render(<Recipes />);
    expect(screen.getByRole('list', { name: 'Loading the recipes' })).toHaveAttribute('aria-busy', 'true');

    const lumen = await card('Lumen 7B NVFP4');
    expect(within(lumen).getByText('Lumen 7B in NVFP4 on one Spark with vLLM.')).toBeInTheDocument();
    expect(within(lumen).getByText('Needs 1 Spark · 60 GiB of free memory')).toBeInTheDocument();
    expect(within(lumen).getByText('example-labs/Lumen-7B-NVFP4')).toBeInTheDocument();
    expect(within(lumen).getByRole('link', { name: /^example-labs\/Lumen-7B-NVFP4-vLLM/ })).toHaveAttribute('href', LUMEN.url);
    expect(within(lumen).getByRole('button', { name: 'Serve Lumen 7B NVFP4' })).toBeEnabled();
    expect(within(await card('Quartz 70B')).getByText('Needs 2 Sparks · 100 GiB of free memory on each Spark')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Recipes from github.com/example-labs' })).toBeInTheDocument();
  });

  it('shows why a recipe cannot be served yet and the fix, and offers no Serve button for it', async () => {
    consoleWith(LIST);
    render(<Recipes />);
    const basalt = await card(BASALT.repo);
    expect(within(basalt).getByText('Not servable yet')).toBeInTheDocument();
    expect(within(basalt).getByText('This recipe has no sparkline.toml')).toBeInTheDocument();
    expect(within(basalt).getByText('sparkline.toml', { selector: 'code' })).toBeInTheDocument(); // the fix
    expect(within(basalt).queryByRole('button')).toBeNull();
  });

  it('says so when there are no recipes', async () => {
    consoleWith({ ...LIST, 'GET /api/v1/recipes': { body: { ...VIEW, recipes: [] } } });
    render(<Recipes />);
    expect(await screen.findByText('No recipes yet')).toBeInTheDocument();
    expect(screen.getByText('github.com/example-labs has no repository that looks like a recipe.')).toBeInTheDocument();
  });

  it('keeps the last list when GitHub cannot be reached, shows the problem, and Refresh asks GitHub again', async () => {
    const calls = consoleWith({ ...LIST, 'GET /api/v1/recipes': { body: { ...VIEW, problem: RATE_LIMITED } }, 'GET /api/v1/recipes?refresh=1': { body: VIEW } });
    render(<Recipes />);
    expect(await screen.findByText('GitHub is not answering')).toBeInTheDocument();
    expect(screen.getByText(/the hourly limit for requests without a token is used up/)).toBeInTheDocument();
    expect(await card('Lumen 7B NVFP4')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => { expect(screen.queryByText('GitHub is not answering')).toBeNull(); });
    expect(calls.map((c) => c.key)).toContain('GET /api/v1/recipes?refresh=1');
    expect(await card('Lumen 7B NVFP4')).toBeInTheDocument();
  });

  it('shows the problem in full with a retry when GitHub cannot be reached and there is no list to keep', async () => {
    consoleWith({ ...LIST, 'GET /api/v1/recipes': { body: { ...VIEW, fetched_ts: null, recipes: [], problem: RATE_LIMITED } }, 'GET /api/v1/recipes?refresh=1': { body: VIEW } });
    render(<Recipes />);
    expect(await screen.findByRole('heading', { name: 'GitHub is not answering' })).toBeInTheDocument();
    expect(screen.getByText('Wait for the limit to reset, then refresh.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await card('Lumen 7B NVFP4')).toBeInTheDocument();
  });

  it('says how to turn recipes on when the console has them off', async () => {
    const off = problem(403, 'Recipes are turned off on this console', 'console.toml has recipes = false.', 'Set `recipes = true` in `console.toml` and restart the console.');
    consoleWith({ 'GET /api/v1/recipes': off, 'GET /api/v1/serves': off });
    render(<Recipes />);
    expect(await screen.findByRole('heading', { name: 'Recipes are turned off on this console' })).toBeInTheDocument();
    expect(screen.getByText('recipes = true', { selector: 'code' })).toBeInTheDocument();
    expect(screen.queryByRole('article')).toBeNull();
    expect(screen.getAllByText('Recipes are turned off on this console')).toHaveLength(1); // not once more for the serves
  });
});

describe('the serve dialog', () => {
  it('shows the commit, each node and its rank, every check, and the commands collapsed until opened', async () => {
    consoleWith({ ...LIST, [PREFLIGHT]: { body: preflight({ checks: [...preflight().checks, WARNING] }) } });
    render(<Recipes />);
    const dialog = await openDialog();
    expect(within(dialog).getByRole('status')).toHaveTextContent('Checking whether Quartz 70B can start…');

    expect(await within(dialog).findByText(SHA.slice(0, 7))).toBeInTheDocument();
    expect(within(dialog).queryByText(SHA)).toBeNull();
    expect(within(dialog).getByText(/Pin the image digest/)).toHaveTextContent(/^3f9c2ab Pin the image digest · \d+ \w+ 20\d\d$/);
    const ranks = within(within(dialog).getByRole('list', { name: 'Nodes and their ranks' })).getAllByRole('listitem');
    expect(ranks.map((li) => li.textContent)).toEqual(['spark1Head (rank 0), answers requests on port 8000', 'spark2Worker (rank 1)']);

    const checks = within(within(dialog).getByRole('list', { name: 'Checks' })).getAllByRole('listitem');
    expect(checks).toHaveLength(6);
    // What needs attention comes first, with its message, cause, fix and node.
    expect(checks[0]).toHaveTextContent('Warning');
    expect(checks[0]).toHaveTextContent('Free disk space on spark1');
    expect(checks[0]).toHaveTextContent('spark1 may run out of disk');
    expect(checks[0]).toHaveTextContent('The model cache has 20 GiB free.');
    expect(checks[0]).toHaveTextContent('Fix: Free some space under the model cache.');
    expect(checks[1]).toHaveTextContent('Pass');
    expect(within(dialog).getByText('1 warning')).toBeInTheDocument();

    const head = within(dialog).getByText('spark1: 3 commands').closest('details') as HTMLDetailsElement;
    expect(head.open).toBe(false);
    const steps = within(head).getAllByRole('listitem');
    expect(steps.map((li) => li.querySelector('.serve-cmds__label')?.textContent)).toEqual(['1. Pull the image', '2. Download the weights', '3. Start the container', '4. Wait until the server answers']);
    expect(steps[2]?.querySelector('pre')).toHaveTextContent("docker run \\ -d \\ --gpus all \\ --name sparkline-serve-head vllm/vllm-openai@sha256:0000 \\ --served-model-name 'Quartz 70B'");
    expect(within(steps[2] as HTMLElement).getByRole('button', { name: 'Copy step 3 for spark1' })).toBeInTheDocument();
    expect(within(dialog).getByText('spark2: 2 commands')).toBeInTheDocument();
  });

  it('keeps Start disabled while a check blocks, and says which', async () => {
    consoleWith({ ...LIST, [PREFLIGHT]: { body: preflight({ checks: [...preflight().checks, BLOCKED], ok: false }) } });
    render(<Recipes />);
    const dialog = await openDialog();
    const blocked = (await within(dialog).findAllByRole('listitem')).find((li) => li.textContent.includes('Blocks the start'));
    expect(blocked).toHaveTextContent('Free memory on spark2');
    expect(blocked).toHaveTextContent('spark2 has 41 GiB free, and this recipe needs 100 GiB');
    expect(blocked).toHaveTextContent('A model server on port 8000 holds 70 GiB.');
    expect(blocked).toHaveTextContent('Fix: Stop the other model server on spark2, then try again.');
    expect(startButton(dialog)).toBeDisabled();
    expect(startButton(dialog)).toHaveAccessibleDescription('Can’t start: spark2 has 41 GiB free, and this recipe needs 100 GiB');
    expect(within(dialog).getByText('1 blocks the start')).toBeInTheDocument();
  });

  it('lets a recipe with only warnings start', async () => {
    consoleWith({ ...LIST, [PREFLIGHT]: { body: preflight({ checks: [...preflight().checks, WARNING] }) } });
    render(<Recipes />);
    const dialog = await openDialog();
    await within(dialog).findByText('spark1 may run out of disk');
    expect(startButton(dialog)).toBeEnabled();
  });

  it('starts the commit it showed, closes, and takes the reader to the serve at the top of the page', async () => {
    const calls = consoleWith({ ...LIST, [PREFLIGHT]: { body: preflight() }, 'POST /api/v1/serves': { status: 201, body: serve() } });
    render(<Recipes />);
    const dialog = await openDialog();
    await within(dialog).findByText(SHA.slice(0, 7));
    fireEvent.click(startButton(dialog));

    const panel = await screen.findByRole('region', { name: 'Quartz 70B' });
    expect(calls.find((c) => c.key === 'POST /api/v1/serves')?.body).toEqual({ repo: QUARTZ.repo, sha: SHA, assignments: { spark1: 0, spark2: 1 }, confirm: true });
    expect(screen.queryByRole('dialog', { name: 'Serve Quartz 70B' })).toBeNull();
    expect(within(panel).getByText('Pulling the image', { selector: '.serve__phase' })).toBeInTheDocument();
    expect(panel.compareDocumentPosition(await card('Quartz 70B')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await waitFor(() => { expect(within(panel).getByRole('heading', { name: 'Quartz 70B' })).toHaveFocus(); });
  });

  it('reloads and says the recipe changed when the console refuses the commit, then starts the new one', async () => {
    let head = SHA;
    const calls = consoleWith({
      ...LIST,
      [PREFLIGHT]: () => ({ body: preflight({ sha: head, commit_message: head === SHA ? 'Pin the image digest' : 'Raise the context length' }) }),
      'POST /api/v1/serves': () => (head === SHA ? ((head = NEW_SHA), problem(409, 'The recipe changed since it was shown', 'Its default branch moved.', 'Review it again.')) : { status: 201, body: serve({ sha: NEW_SHA }) }),
    });
    render(<Recipes />);
    const dialog = await openDialog();
    await within(dialog).findByText(SHA.slice(0, 7));
    fireEvent.click(startButton(dialog));

    expect(await within(dialog).findByText('The recipe changed, so nothing was started')).toBeInTheDocument();
    expect(within(dialog).getByRole('alert')).toHaveTextContent(`It is now at commit ${NEW_SHA.slice(0, 7)}.`);
    expect(within(dialog).getByText(/Raise the context length/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Pin the image digest/)).toBeNull();
    expect(calls.filter((c) => c.key === PREFLIGHT)).toHaveLength(2);

    fireEvent.click(startButton(dialog));
    await screen.findByRole('region', { name: 'Quartz 70B' });
    expect(calls.filter((c) => c.key === 'POST /api/v1/serves').map((c) => (c.body as { sha: string }).sha)).toEqual([SHA, NEW_SHA]);
  });

  it('shows why a start was refused when a check now blocks, with the reloaded checks', async () => {
    let refused = false;
    consoleWith({
      ...LIST,
      [PREFLIGHT]: () => ({ body: refused ? preflight({ checks: [BLOCKED], ok: false }) : preflight() }),
      'POST /api/v1/serves': () => ((refused = true), problem(409, 'Quartz 70B can’t start right now', 'spark2 no longer has enough free memory.', 'Free memory on spark2.')),
    });
    render(<Recipes />);
    const dialog = await openDialog();
    await within(dialog).findByText(SHA.slice(0, 7));
    fireEvent.click(startButton(dialog));
    expect(await within(dialog).findByText('Quartz 70B can’t start right now')).toBeInTheDocument();
    expect(await within(dialog).findByText('Blocks the start')).toBeInTheDocument();
    expect(startButton(dialog)).toBeDisabled();
    expect(screen.queryByRole('region', { name: 'Quartz 70B' })).toBeNull();
  });

  it('offers a retry when the preflight cannot be loaded', async () => {
    let fail = true;
    consoleWith({ ...LIST, [PREFLIGHT]: () => (fail ? ((fail = false), problem(502, 'GitHub did not answer', 'Timed out.', 'Try again.')) : { body: preflight() }) });
    render(<Recipes />);
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('heading', { name: 'GitHub did not answer' })).toBeInTheDocument();
    expect(startButton(dialog)).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog).findByText(SHA.slice(0, 7))).toBeInTheDocument();
  });
});

describe('a serve', () => {
  const show = async (s = serve(), routes: Routes = {}) => {
    const calls = consoleWith({ ...LIST, 'GET /api/v1/serves': { body: [s] }, ...routes });
    render(<Recipes />);
    return { calls, panel: await screen.findByRole('region', { name: s.name }) };
  };

  it('follows the stream: phases per node, then the address to send requests to', async () => {
    const { panel } = await show();
    const nodes = () => within(within(panel).getByRole('list', { name: 'Nodes serving Quartz 70B' })).getAllByRole('listitem').map((li) => li.textContent);
    expect(within(panel).getByText('example-labs/Quartz-70B-2x-vLLM at commit 3f9c2ab')).toBeInTheDocument();
    expect(nodes()).toEqual(['spark1Head (rank 0)StartingWaiting for the worker', 'spark2Worker (rank 1)StartingPulling the image']);
    expect(within(panel).queryByText(/Send requests to/)).toBeNull();
    expect(within(panel).getByRole('region', { name: 'Log of Quartz 70B' })).toHaveTextContent('[spark2] Pulling from vllm/vllm-openai');

    const s = serve();
    act(() => { dispatch({ type: 'serve', serve: { ...s, phase: 'Loading the model', nodes: { spark1: nodeState('spark1', 0, { phase: 'Loading the model' }), spark2: nodeState('spark2', 1, { status: 'serving' }) } } }); });
    expect(within(panel).getByText('Loading the model', { selector: '.serve__phase' })).toBeInTheDocument();
    expect(nodes()).toEqual(['spark1Head (rank 0)StartingLoading the model', 'spark2Worker (rank 1)Serving']);

    act(() => { dispatch({ type: 'serve', serve: { ...s, status: 'serving', phase: '' } }); });
    expect(within(panel).getByText('http://spark1:8000/v1')).toBeInTheDocument();
    expect(within(panel).getByText('Quartz 70B: serving')).toBeInTheDocument(); // announced politely
  });

  it('never lets a list fetched earlier move a serve backwards', () => {
    useServes.getState().upsert([serve({ status: 'serving' })]);
    useServes.getState().upsert([serve({ status: 'starting' })]);
    expect(useServes.getState().serves.sv1?.status).toBe('serving');
  });

  it('stops after a confirmation that says what stopping does', async () => {
    const { calls, panel } = await show(serve({ status: 'serving', phase: '' }), { 'POST /api/v1/serves/sv1/stop': { status: 202, body: serve({ status: 'stopping', phase: 'Removing the containers' }) } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Stop Quartz 70B' }));
    const confirm = screen.getByRole('dialog', { name: 'Stop Quartz 70B?' });
    expect(within(confirm).getByText('Stops and removes the recipe\'s containers on spark1 and spark2.')).toBeInTheDocument();
    expect(within(confirm).getByText('Requests to http://spark1:8000/v1 fail until it is served again.')).toBeInTheDocument();
    expect(calls.some((c) => c.key.endsWith('/stop'))).toBe(false);

    fireEvent.click(within(confirm).getByRole('button', { name: 'Stop serving' }));
    expect(await within(panel).findByText('Removing the containers')).toBeInTheDocument();
    expect(calls.filter((c) => c.key === 'POST /api/v1/serves/sv1/stop')).toHaveLength(1);
    expect(within(panel).getByRole('button', { name: 'Stopping…' })).toBeDisabled();
    expect(within(panel).queryByText(/Send requests to/)).toBeNull();

    act(() => { dispatch({ type: 'serve', serve: serve({ status: 'stopped', phase: '', finished_ts: 1_790_000_900 }) }); });
    expect(within(panel).getByText(/^Stopped/)).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /Stop/ })).toBeNull();
  });

  it('says why when stopping fails, and Stop can be tried again', async () => {
    const { panel } = await show(serve({ status: 'serving', phase: '' }), { 'POST /api/v1/serves/sv1/stop': problem(502, 'spark2 did not answer', 'Its agent is unreachable.', 'Check the agent on spark2.') });
    fireEvent.click(within(panel).getByRole('button', { name: 'Stop Quartz 70B' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Stop Quartz 70B?' })).getByRole('button', { name: 'Stop serving' }));
    expect(await within(panel).findByText('spark2 did not answer')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Stop Quartz 70B' })).toBeEnabled();
  });

  it('shows a failed serve with its problem in full', async () => {
    const error = { message: 'The image could not be pulled on spark2', cause: 'Docker answered: manifest unknown.', fix: 'Check the image digest in `sparkline.toml`.' };
    const { panel } = await show(serve({ status: 'failed', phase: '', finished_ts: 1_790_000_400, error }));
    expect(within(panel).getByRole('heading', { name: error.message })).toBeInTheDocument();
    expect(within(panel).getByText('Docker answered: manifest unknown.')).toBeInTheDocument();
    expect(within(panel).getByText('sparkline.toml', { selector: 'code' })).toBeInTheDocument();
    expect(within(panel).getByText(/^Failed/)).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: /Stop/ })).toBeNull();
  });

  it('shows the serve still running and the newest that ended, not older ones', async () => {
    consoleWith({ ...LIST, 'GET /api/v1/serves': { body: [
      serve({ id: 'old', name: 'Lumen 7B NVFP4', status: 'stopped', created_ts: 10, finished_ts: 20 }),
      serve({ id: 'run', name: 'Quartz 70B', status: 'serving', created_ts: 30 }),
      serve({ id: 'new', name: 'Lumen 7B NVFP4', status: 'failed', created_ts: 40, finished_ts: 50 }),
    ] } });
    render(<Recipes />);
    expect(await screen.findByRole('region', { name: 'Quartz 70B' })).toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: 'Lumen 7B NVFP4' })).toHaveLength(1);
  });
});

describe('commandText', () => {
  it('quotes what a shell would split and keeps plain arguments as they are', () => {
    expect(commandText([])).toBe('');
    expect(commandText(['docker', 'pull', 'a/b@sha256:0f'])).toBe('docker pull a/b@sha256:0f');
    expect(commandText(['docker', 'run', '--env', "A=it's here"])).toBe("docker run \\\n  --env 'A=it'\\''s here'");
  });
});

it('does not fetch serves when the connection drops, and reconciles when back live', async () => {
  useConnection.setState({ status: 'live', everLive: true });
  const calls = consoleWith(LIST);
  render(<Recipes />);
  await card('Lumen 7B NVFP4');
  expect(calls.filter((c) => c.key === 'GET /api/v1/serves')).toHaveLength(1);

  act(() => { useConnection.setState({ status: 'offline' }); });
  expect(calls.filter((c) => c.key === 'GET /api/v1/serves')).toHaveLength(1);

  act(() => { useConnection.setState({ status: 'live' }); });
  await waitFor(() => { expect(calls.filter((c) => c.key === 'GET /api/v1/serves')).toHaveLength(2); });
});

it('disables Cancel while starting a serve so a late start cannot race with a new dialog', async () => {
  consoleWith({ ...LIST, [PREFLIGHT]: { body: preflight() }, 'POST /api/v1/serves': PENDING });
  render(<Recipes />);
  const dialog = await openDialog();
  await within(dialog).findByText(SHA.slice(0, 7));
  fireEvent.click(startButton(dialog));
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();
  expect(within(dialog).getByRole('button', { name: 'Starting…' })).toBeDisabled();
});

it('keeps a pending list request from blocking the serves', async () => {
  consoleWith({ 'GET /api/v1/recipes': PENDING, 'GET /api/v1/serves': { body: [serve()] } });
  render(<Recipes />);
  expect(await screen.findByRole('region', { name: 'Quartz 70B' })).toBeInTheDocument();
  expect(screen.getByRole('list', { name: 'Loading the recipes' })).toBeInTheDocument();
});

describe('serveAddress', () => {
  const s = { head: 'spark1', port: 8000 };

  it('uses the host the console reaches the head on', () => {
    expect(serveAddress(s, 'http://spark1.example:9750')).toBe('http://spark1.example:8000/v1');
  });

  it('uses the browser\'s host when the console reaches the head on loopback', () => {
    expect(serveAddress(s, 'http://127.0.0.1:9750')).toBe(`http://${window.location.hostname}:8000/v1`);
  });

  it('falls back to the node id when the node has no usable URL', () => {
    expect(serveAddress(s)).toBe('http://spark1:8000/v1');
    expect(serveAddress(s, 'not a url')).toBe('http://spark1:8000/v1');
  });
});

describe('workflow deep links, URL filters, recent serves and rank swaps', () => {
  it('distinguishes absent discovery from a stale recipe poll, and recovers with the current model ID', () => {
    useConnection.setState({ status: 'live', everLive: true });
    const head = 'recipe-freshness';
    const base = sampleJson as unknown as Sample;
    const send = (dt: number, patch: Partial<Sample> = {}) => {
      act(() => {
        liveStore.pushSample({ ...base, node_id: head, ts: base.ts + dt, ...patch });
        liveStore.flush();
      });
    };
    const view = render(<ServePanel serve={serve({ head, status: 'serving' })} />);
    try {
      expect(screen.getByRole('link', { name: 'Benchmark this server' })).toBeVisible();
      send(0);
      expect(screen.getByRole('link', { name: 'Benchmark this model' })).toBeVisible();
      send(1, { errors: { llm: 'Timed out' } });
      expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
      send(11);
      expect(screen.queryByRole('link', { name: /Benchmark/ })).toBeNull();
      expect(screen.getByText('Waiting for fresh model server readings.')).toBeVisible();
      const llm = base.llm?.map((srv) => ({ ...srv, scraped_ts: base.ts + 12 }));
      send(12, { llm });
      expect(screen.getByRole('link', { name: 'Benchmark this model' })).toBeVisible();
      send(13, { llm: llm?.map((srv) => ({ ...srv, models: srv.models.map((m) => ({ ...m, id_shortened: true })) })) });
      expect(screen.getByRole('link', { name: 'Benchmark this server' }).getAttribute('href')).not.toContain('model=');
    } finally {
      view.unmount();
      liveStore.removeNode(head);
    }
  });

  it('hides the recipe benchmark while the head or console is offline and recovers without model metrics', () => {
    const head = 'recipe-head';
    const online = { node_id: head, url: '', status: 'online' as const, since: 0, last_sample_ts: null, error: null, info: null, next_retry_ts: null };
    useConnection.setState({ status: 'live', everLive: true });
    useCluster.getState().setNode(online);
    render(<ServePanel serve={serve({ head, status: 'serving' })} />);
    const link = () => screen.queryByRole('link', { name: 'Benchmark this server' });
    expect(link()).toHaveAttribute('href', '/benchmarks?configure=llm-inference&node=recipe-head&port=8000&serve=sv1');
    for (const status of ['stale', 'offline', 'error'] as const) {
      act(() => { useCluster.getState().setNode({ ...online, status }); });
      expect(link()).toBeNull();
      expect(screen.getByText('Waiting for fresh model server readings.')).toBeVisible();
    }
    act(() => { useCluster.getState().setNode(online); });
    expect(link()).toBeVisible();
    act(() => { useConnection.setState({ status: 'reconnecting' }); });
    expect(link()).toBeNull();
    act(() => { useConnection.setState({ status: 'live' }); });
    expect(link()).toBeVisible();
  });

  it('links RecipeCard to /fit and a serving recipe to inference on its head and port, without guessing a model id', async () => {
    useConnection.setState({ status: 'live', everLive: true });
    consoleWith({ ...LIST, 'GET /api/v1/serves': { body: [serve({ status: 'serving', phase: '' })] } });
    render(<Recipes />);
    const lumen = await card('Lumen 7B NVFP4');
    expect(within(lumen).getByRole('link', { name: 'Check fit' })).toHaveAttribute('href', '/fit?repo=example-labs%2FLumen-7B-NVFP4');

    const panel = await screen.findByRole('region', { name: 'Quartz 70B' });
    expect(within(panel).getByRole('link', { name: 'Benchmark this server' })).toHaveAttribute('href', '/benchmarks?configure=llm-inference&node=spark1&port=8000&serve=sv1');
  });

  it('supports ?q= and ?family= URL filtering', async () => {
    window.history.replaceState(null, '', '/recipes?q=Quartz&family=Quartz');
    consoleWith(LIST);
    render(<Recipes />);
    expect(await card('Quartz 70B')).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: 'Lumen 7B NVFP4' })).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Clear recipe search' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Filter by family' }), 'Lumen');
    expect(await card('Lumen 7B NVFP4')).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: 'Quartz 70B' })).not.toBeInTheDocument();
    expect(window.location.search).toContain('family=Lumen');
  });

  it('keeps a recent failed serve visible even after a newer serve starts, and keeps older serves inspectable under Recent serves', async () => {
    const failed = serve({ id: 'fail1', name: 'Lumen 7B NVFP4', status: 'failed', created_ts: 40, finished_ts: 45 });
    const older = serve({ id: 'old1', name: 'Basalt 120B', status: 'stopped', created_ts: 10, finished_ts: 15 });
    const active = serve({ id: 'run1', name: 'Quartz 70B', status: 'serving', created_ts: 60 });

    expect(shownServes({ fail1: failed, old1: older, run1: active }).map((s) => s.id)).toEqual(['run1', 'fail1']);
    expect(recentEndedServes({ fail1: failed, old1: older, run1: active }).map((s) => s.id)).toEqual(['old1']);

    consoleWith({ ...LIST, 'GET /api/v1/serves': { body: [older, failed, active] } });
    render(<Recipes />);
    expect(await screen.findByRole('region', { name: 'Quartz 70B' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Lumen 7B NVFP4' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Basalt 120B' })).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByText('Recent serves (1)'));
    expect(await screen.findByRole('region', { name: 'Basalt 120B' })).toBeInTheDocument();
  });

  it('allows swapping Head/Worker ranks and surplus eligible nodes in ServeDialog', async () => {
    expect(swapAssignmentRank({ spark1: 0, spark2: 1 }, 0, 'spark2')).toEqual({ spark1: 1, spark2: 0 });
    expect(swapAssignmentRank({ spark1: 0, spark2: 1 }, 1, 'spark3')).toEqual({ spark1: 0, spark3: 1 });

    useCluster.setState({
      order: ['spark1', 'spark2', 'spark3'],
      nodes: {
        spark1: { node_id: 'spark1', url: '', status: 'online', since: 0, last_sample_ts: 1, error: null, info: null, next_retry_ts: null },
        spark2: { node_id: 'spark2', url: '', status: 'online', since: 0, last_sample_ts: 1, error: null, info: null, next_retry_ts: null },
        spark3: { node_id: 'spark3', url: '', status: 'online', since: 0, last_sample_ts: 1, error: null, info: null, next_retry_ts: null },
      },
    });
    const calls = consoleWith({ ...LIST, [PREFLIGHT]: { body: preflight() }, 'POST /api/v1/serves': { status: 201, body: serve({ head: 'spark2' }) } });
    render(<Recipes />);
    const dialog = await openDialog();
    await within(dialog).findByText(SHA.slice(0, 7));

    const user = userEvent.setup();
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Head (rank 0)' }), 'spark2');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Worker (rank 1)' }), 'spark3');
    expect(within(dialog).getByText('Assignments updated; starting uses the ranks shown above.')).toBeInTheDocument();

    await user.click(startButton(dialog));
    await screen.findByRole('region', { name: 'Quartz 70B' });
    expect(calls.find((c) => c.key === 'POST /api/v1/serves')?.body).toEqual({
      repo: QUARTZ.repo,
      sha: SHA,
      assignments: { spark2: 0, spark3: 1 },
      confirm: true,
    });
  });
});
