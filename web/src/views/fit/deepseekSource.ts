export const EXL3 = 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3';
export const NATIVE = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
export const EXL3_RECIPE = 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3-2.78bpw-vLLM-2x-DGX-Spark';
export const EXL3_PLAN = '/fit?deepseek=1214';

/** Exact public IDs only. The unqualified name needs a choice of weights and engine. */
export function deepSeekSource(repo: string | null) {
  const clean = repo?.trim();
  if (!clean || !/^[a-zA-Z0-9./:-]+$/.test(clean)) return null;
  const name = clean.toLowerCase();
  if (name === NATIVE.slice(NATIVE.indexOf('/') + 1).toLowerCase()) return 'native';
  const origin = 'https://huggingface.co/';
  const id = name.startsWith(origin) ? name.slice(origin.length).replace(/\/$/, '') : name;
  if (id === EXL3.toLowerCase()) return 'exl3';
  if (id === NATIVE.toLowerCase()) return 'native';
  return null;
}
