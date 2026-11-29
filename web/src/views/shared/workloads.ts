// Pure GPU process / workload classification helpers shared across Overview and Benchmarks.
import type { ProcSample } from '../../lib/types';

/** GPU processes: anything holding GPU memory or showing GPU utilisation. */
export function gpuProcesses(procs: readonly ProcSample[] | null | undefined): ProcSample[] {
  return (procs ?? []).filter((p) => (p.gpu_mem ?? 0) > 0 || (p.gpu_util ?? 0) > 0);
}

/** The process that best describes what a node is doing: most GPU memory, then most GPU utilisation. */
export function topGpuProcess(procs: readonly ProcSample[] | null | undefined): ProcSample | null {
  let best: ProcSample | null = null;
  for (const p of gpuProcesses(procs)) {
    if (!best || (p.gpu_mem ?? 0) > (best.gpu_mem ?? 0) || ((p.gpu_mem ?? 0) === (best.gpu_mem ?? 0) && (p.gpu_util ?? 0) > (best.gpu_util ?? 0))) {
      best = p;
    }
  }
  return best;
}

/** Name for a workload: detected model, else container, else process name. */
export const workloadName = (p: ProcSample) => p.model ?? p.container ?? p.name;

const SERVING = /serv(e|er|ing)|vllm|sglang|text-generation|llama-server|trtllm|triton|ollama/i;
/** Inference servers say so in their command line (vLLM, `serve_*.py`, `api_server`, llama-server…). */
export const isServing = (p: ProcSample) => SERVING.test(`${p.name} ${p.cmdline} ${p.container ?? ''}`);
