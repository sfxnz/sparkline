// Test fixtures for the recipes page, shaped exactly like the console's. Every name here is invented.
import type { Check, NodeServeState, Preflight, Recipe, RecipesView, Serve } from '../../lib/types';

const OWNER = 'example-labs';
export const SHA = '3f9c2ab41d07e6558a1b0c9d2e4f6a8b0c1d2e3f';
export const NEW_SHA = 'b71e05c9a2d34f6887a0b1c2d3e4f5a6b7c8d9e0';

const recipe = (repo: string, r: Partial<Recipe>): Recipe => ({
  owner: OWNER,
  repo,
  description: '',
  url: `https://github.com/${OWNER}/${repo}`,
  pushed_ts: 1_790_000_000,
  default_branch: 'main',
  nodes: null,
  servable: null,
  name: null,
  port: null,
  min_available_gib: null,
  models: [],
  image: null,
  ...r,
});

export const LUMEN = recipe('Lumen-7B-NVFP4-vLLM', {
  name: 'Lumen 7B NVFP4',
  description: 'Lumen 7B in NVFP4 on one Spark with vLLM.',
  nodes: 1,
  port: 8000,
  min_available_gib: 60,
  models: ['example-labs/Lumen-7B-NVFP4'],
  image: 'vllm/vllm-openai@sha256:0000000000000000000000000000000000000000000000000000000000000000',
});

export const QUARTZ = recipe('Quartz-70B-2x-vLLM', {
  name: 'Quartz 70B',
  description: 'Quartz 70B across two Sparks over the interconnect.',
  nodes: 2,
  port: 8000,
  min_available_gib: 100,
  models: ['example-labs/Quartz-70B-NVFP4'],
});

export const BASALT = recipe('Basalt-120B-2x-EXL3', {
  description: 'Basalt 120B in EXL3 across two Sparks.',
  nodes: 2,
  servable: {
    message: 'This recipe has no sparkline.toml',
    cause: 'Sparkline only starts recipes that declare their image, models and arguments.',
    fix: 'Add a `sparkline.toml` to the root of the repository.',
  },
});

export const VIEW: RecipesView = { owner: OWNER, fetched_ts: 1_790_000_100, recipes: [LUMEN, QUARTZ, BASALT], problem: null };

export const RATE_LIMITED = {
  message: 'GitHub is not answering',
  cause: 'GitHub answered 403: the hourly limit for requests without a token is used up.',
  fix: 'Wait for the limit to reset, then refresh.',
};

const pass = (id: string, node: string | null = null): Check => ({ id, node, ok: true, blocking: true, problem: null });

export const preflight = (p: Partial<Preflight> = {}): Preflight => ({
  recipe: QUARTZ,
  sha: SHA,
  commit_message: 'Pin the image digest\n\nLonger body that the dialog leaves out.',
  commit_ts: 1_790_000_000,
  assignments: { spark2: 1, spark1: 0 },
  steps: {
    spark1: [
      { kind: 'pull', argv: ['docker', 'pull', 'vllm/vllm-openai@sha256:0000'] },
      { kind: 'download', argv: ['docker', 'run', '--rm', 'vllm/vllm-openai@sha256:0000', 'hf', 'download', 'example-labs/Quartz-70B-NVFP4'] },
      { kind: 'run', argv: ['docker', 'run', '-d', '--gpus', 'all', '--name', 'sparkline-serve-head', 'vllm/vllm-openai@sha256:0000', '--served-model-name', 'Quartz 70B'] },
      { kind: 'ready', argv: [] },
    ],
    spark2: [
      { kind: 'pull', argv: ['docker', 'pull', 'vllm/vllm-openai@sha256:0000'] },
      { kind: 'run', argv: ['docker', 'run', '-d', '--name', 'sparkline-serve-worker', 'vllm/vllm-openai@sha256:0000'] },
    ],
  },
  checks: [pass('nodes'), pass('serving', 'spark1'), pass('serving', 'spark2'), pass('memory', 'spark1'), pass('memory', 'spark2')],
  ok: true,
  ...p,
});

export const BLOCKED: Check = {
  id: 'memory',
  node: 'spark2',
  ok: false,
  blocking: true,
  problem: { message: 'spark2 has 41 GiB free, and this recipe needs 100 GiB', cause: 'A model server on port 8000 holds 70 GiB.', fix: 'Stop the other model server on spark2, then try again.' },
};

export const WARNING: Check = {
  id: 'disk',
  node: 'spark1',
  ok: false,
  blocking: false,
  problem: { message: 'spark1 may run out of disk', cause: 'The model cache has 20 GiB free.', fix: 'Free some space under the model cache.' },
};

export const nodeState = (node_id: string, rank: number, p: Partial<NodeServeState>): NodeServeState => ({
  serve_id: 'sv1',
  owner: OWNER,
  repo: QUARTZ.repo,
  sha: SHA,
  node_id,
  rank,
  port: 8000,
  status: 'starting',
  phase: '',
  started_ts: 1_790_000_200,
  finished_ts: null,
  error: null,
  log_tail: [],
  ...p,
});

export const serve = (p: Partial<Serve> = {}): Serve => ({
  id: 'sv1',
  owner: OWNER,
  repo: QUARTZ.repo,
  sha: SHA,
  name: 'Quartz 70B',
  port: 8000,
  head: 'spark1',
  status: 'starting',
  phase: 'Pulling the image',
  created_ts: 1_790_000_200,
  finished_ts: null,
  nodes: {
    spark1: nodeState('spark1', 0, { phase: 'Waiting for the worker' }),
    spark2: nodeState('spark2', 1, { phase: 'Pulling the image', log_tail: ['Pulling from vllm/vllm-openai'] }),
  },
  error: null,
  ...p,
});
