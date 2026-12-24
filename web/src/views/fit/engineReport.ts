import { EXL3, NATIVE } from './deepseekSource';

/** Only known engine identifiers and counts leave the reader. Never return filenames,
 * raw diagnostics, model paths, arguments, credentials or other text from a log. */
export interface EngineReport {
  engine: 'vLLM' | 'llama.cpp' | 'TensorFold';
  ranks?: number;
  context?: number;
  sequences?: number;
  pool?: number;
  partitions?: number;
  block?: number;
  wholeWindows: boolean;
  packed1214?: { prefill: number; cacheBytes: number };
}

const MAX_FILE = 16 * 1024 ** 2;
const MAX_LINE = 256 * 1024;
const MAX_CONTEXT = 16 * 1024 ** 2;
const MAX_POOL = 2 ** 40;
const MAX_COUNT = 65536;
const PACKED_CACHE_BYTES = [4, 5, 6].map((gib) => String(gib * 2 ** 30));

class ReportError extends Error {}

function invalid(): never {
  throw new ReportError('Incomplete or invalid startup limits. Select one complete engine startup log.');
}

function ambiguous(): never {
  throw new ReportError('Duplicate or conflicting startup limits. Select a log from just one engine boot.');
}

function topology(): never {
  throw new ReportError('This layout is unsupported. Use one or two tensor-parallel ranks without pipeline or data parallelism.');
}

function count(raw: string | undefined, max: number): number {
  if (!raw || !/^(?:[1-9]\d{0,12}|[1-9]\d{0,2}(?:,\d{3}){1,4})$/.test(raw)) invalid();
  const n = Number(raw.replaceAll(',', ''));
  if (n > max) invalid();
  return n;
}

function once(line: string, pattern: RegExp) {
  const match = pattern.exec(line);
  if (match && pattern.global && pattern.exec(line)) ambiguous();
  return match;
}

// Read only top-level scalar settings in vLLM's Python dict or V1 config repr.
// Quotes, nested draft configs and compilation options can contain the same keys.
function* settings(raw: string, dict: boolean) {
  if (dict && !(raw.startsWith('{') && raw.endsWith('}'))) invalid();
  const text = dict ? raw.slice(1, -1) : raw;
  if (dict && !text.trim()) return;
  const stack: string[] = [];
  let quote = '';
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const c = text.charAt(i);
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '(' || c === '[' || c === '{') {
      if (stack.length > 64) invalid();
      stack.push(c === '(' ? ')' : c === '[' ? ']' : '}');
    } else if (c === ')' || c === ']' || c === '}') {
      if (stack.pop() !== c) invalid();
    } else if ((c === ',' || c === '') && !stack.length) {
      const part = text.slice(start, i).trim();
      const pair = /^(['"]?)(\w+)\1\s*[:=]\s*(.*)$/.exec(part);
      if (!pair?.[2] || !pair[3]) invalid();
      yield [pair[2], pair[3]] as const;
      start = i + 1;
    }
  }
  if (quote || stack.length) invalid();
}

// Python dict values are quoted. Some V1 init settings also have a bare representation.
function literal(value: string, dict: boolean) {
  const quote = value[0];
  if ((quote === '"' || quote === "'") && value.endsWith(quote)) return value.slice(1, -1);
  return dict ? '' : value;
}

function weights1214(value: string) {
  if (value === EXL3) return true;
  if (!/^\/[\w./-]+$/.test(value) || value.includes('/../')) return false;
  const path = value.replace(/\/$/, '').split('/');
  const name = path.at(-1) ?? '';
  if (name === EXL3.split('/')[1]) return true;
  return path.at(-3) === 'models--' + EXL3.replace('/', '--') && path.at(-2) === 'snapshots' &&
    /^(main|[a-f0-9]{40})$/.test(name);
}

// Only accept the fixed DSpark form. An unfamiliar draft config should still
// allow a generic whole-window report, even if its nested fields are malformed.
function fixedDraft(raw: string, dict: boolean) {
  const prefix = 'SpeculativeConfig(';
  if (!dict && !(raw.startsWith(prefix) && raw.endsWith(')'))) return false;
  const tokens = dict ? 'num_speculative_tokens' : 'num_spec_tokens';
  const draft = new Map<string, string>();
  try {
    for (const [name, value] of settings(dict ? raw : raw.slice(prefix.length, -1), dict)) {
      if (draft.has(name) || !['method', 'model', 'draft_sample_method', tokens].includes(name)) return false;
      draft.set(name, value);
    }
  } catch {
    return false;
  }
  return literal(draft.get('method') ?? '', dict) === 'dspark' && draft.get(tokens) === '5' &&
    (!draft.has('draft_sample_method') || literal(draft.get('draft_sample_method') ?? '', dict) === 'greedy') &&
    (!draft.has('model') || weights1214(literal(draft.get('model') ?? '', dict)));
}

// Compare whole values, immediately discarding paths and other identifying text.
// Return 0 for contradictory evidence and undefined for unrelated settings.
function packedSignal(name: string, value: string, dict: boolean): number | undefined {
  switch (name) {
    case 'model':
    case 'model_tag':
      return Number(weights1214(literal(value, dict)));
    case 'served_model_name': {
      const alias = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1).trim() : value;
      return Number(literal(alias, dict) === NATIVE);
    }
    case 'quantization':
      return Number(literal(value, dict) === 'exl3');
    case 'kv_cache_dtype':
      return Number(literal(value, dict) === 'fp8');
    case 'speculative_config':
      return Number(fixedDraft(value, dict));
    case 'max_num_batched_tokens':
      return value === '4096' || value === '8192' ? Number(value) : 0;
    case 'kv_cache_memory_bytes':
      return PACKED_CACHE_BYTES.includes(value) ? Number(value) : 0;
  }
}

class Startup {
  private engine?: EngineReport['engine'];
  private seen = new Set<string>();
  private values = new Map<string, number>();
  private compatible1214 = true;

  private select(engine: EngineReport['engine']) {
    if (this.engine && this.engine !== engine) ambiguous();
    this.engine = engine;
  }

  /** Multiple sources may confirm the same field, e.g. V1 init and the cache report.
   * Repeated fields from a single source can mean a restart even if the values match. */
  private set(key: string, value: number, source = key) {
    if (this.seen.has(source) || (this.values.has(key) && this.values.get(key) !== value)) ambiguous();
    this.seen.add(source);
    this.values.set(key, value);
  }

  private ranks(value: string | undefined, source: string) {
    const size = count(value, MAX_COUNT);
    if (size > 2) topology();
    this.set('ranks', size, source);
  }

  private vllmSettings(raw: string, dict: boolean) {
    const source = dict ? 'args' : 'init';
    this.set(source, 1);
    for (const [name, value] of settings(raw, dict)) {
      const key = source + name;
      switch (name) {
        case 'max_num_seqs':
        case 'max_num_active_seqs':
        case 'block_size':
          this.set(name, count(value, MAX_COUNT), key);
          break;
        case 'max_seq_len':
          if (value !== '500000') this.compatible1214 = false;
          if (!dict) this.set('context', count(value, MAX_CONTEXT), key);
          break;
        case 'max_model_len':
          if (value !== '500000') this.compatible1214 = false;
          // A launch option can corroborate the effective limit but may be set to automatic.
          if (dict && !['-1', 'None', 'null', '"auto"', "'auto'"].includes(value)) {
            this.set('configured', count(value, MAX_CONTEXT), key);
          }
          break;
        case 'tensor_parallel_size':
          this.ranks(value, key);
          break;
        case 'nnodes': {
          const hosts = count(value, MAX_COUNT);
          if (hosts > 2) topology();
          this.set(name, hosts, key);
          break;
        }
        case 'data_parallel_size':
        case 'pipeline_parallel_size':
        case 'decode_context_parallel_size':
        case 'prefill_context_parallel_size':
          if (count(value, MAX_COUNT) !== 1) topology();
          this.set(name, 1, key);
          break;
        default: {
          if (!this.compatible1214) break;
          const signal = packedSignal(name, value, dict);
          if (signal === undefined) break;
          if (!signal || this.seen.has(key) || (this.values.has(name) && this.values.get(name) !== signal)) {
            this.compatible1214 = false;
          } else this.set(name, signal, key);
        }
      }
    }
  }

  private packed1214(): EngineReport['packed1214'] {
    const f = this.values;
    const slots = f.get('max_num_seqs');
    const prefill = f.get('max_num_batched_tokens');
    const cacheBytes = f.get('kv_cache_memory_bytes');
    if (!this.compatible1214 || !prefill || !cacheBytes || f.get('ranks') !== 2 || f.get('configured') !== 500000 ||
        (slots !== 16 && slots !== 4) || (f.get('max_num_active_seqs') ?? slots) !== slots ||
        (f.get('nnodes') ?? 2) !== 2 || (f.get('block_size') ?? 64) !== 64 ||
        !['model', 'served_model_name', 'quantization', 'kv_cache_dtype', 'speculative_config'].every((k) => f.has(k))) {
      return undefined;
    }
    return { prefill, cacheBytes };
  }

  private vllm(line: string) {
    this.select('vLLM');
    if (line.startsWith('non-default args:')) {
      this.vllmSettings(line.slice('non-default args:'.length).trim(), true);
      return;
    }
    if (line.startsWith('Initializing a V1 LLM engine')) {
      const init = /^Initializing a V1 LLM engine(?: \([^)]+\))? with config:\s*(.+)$/.exec(line);
      if (!init?.[1]) invalid();
      this.vllmSettings(init[1], false);
      return;
    }
    let concurrency = line;
    if (line.startsWith('GPU KV cache size:')) {
      const pool = /^GPU KV cache size:\s*([\d,]+) tokens(?:,\s*(.+)|\.?)$/.exec(line);
      if (!pool) invalid();
      this.set('pool', count(pool[1], MAX_POOL));
      if (!pool[2]) return;
      concurrency = pool[2];
    }
    // The displayed ratio is rounded. The context here refers to this cache count,
    // whereas "Using max model len" may be printed by a separate drafter.
    const limit = /^Maximum concurrency for ([\d,]+) tokens per request:\s*\d+(?:\.\d+)?x\.?$/.exec(concurrency);
    if (!limit) invalid();
    this.set('context', count(limit[1], MAX_CONTEXT), 'concurrency');
  }

  private llama(line: string) {
    const field = /^(?:.*?\b(?:llama_context|llama_init_from_model|llama_new_context_with_model):\s*)?(n_seq_max|n_ctx|n_ctx_seq|n_ctx_per_seq)\s*=\s*(.*)$/.exec(line);
    if (field?.[1]) {
      this.select('llama.cpp');
      const key = field[1] === 'n_ctx_seq' ? 'n_ctx_per_seq' : field[1];
      this.set(key, count(field[2], key === 'n_seq_max' ? MAX_COUNT : MAX_POOL));
    } else if (/\bsrv\s+load_model:\s*initializing,\s*n_slots\b/.test(line)) {
      this.select('llama.cpp');
      const slots = /\binitializing,\s*n_slots\s*=\s*(\d+),\s*n_ctx_slot\s*=\s*(\d+)(?:,|$)/.exec(line);
      if (!slots) invalid();
      once(line, /\bn_slots\s*=/g);
      once(line, /\bn_ctx_slot\s*=/g);
      this.set('n_seq_max', count(slots[1], MAX_COUNT), 'slots');
      this.set('slot', count(slots[2], MAX_CONTEXT));
    }
  }

  private tensorfold(line: string) {
    if (line.includes('TensorFold ') && line.includes('TP=')) {
      this.select('TensorFold');
      this.ranks(once(line, /\bTP=(\d+)(?=[:,\s]|$)/g)?.[1], 'title');
      for (const parallel of line.matchAll(/\b(?:PP|DP)=([^\s,:]+)/g)) {
        if (parallel[1] !== '1') topology();
      }
    }
    const selection = line.includes('glm kv selection:');
    const serving = line.includes('[tensorfold] serving ');
    const rankInfo = /^info:\s*(?:p2p:\s*)?rank \d+ of\b/.test(line);
    if (selection || serving || rankInfo || line.includes('[tensorfold]')) {
      this.select('TensorFold');
      if (/\brank \d+ of\b/.test(line)) {
        const rank = once(line, /\brank (\d+) of (\d+)(?=[,;:\s]|$)/g);
        if (!rank || Number(rank[1]) >= Number(rank[2])) invalid();
        // P2P initialization and GPU diagnostics both identify the same rank.
        if (rankInfo && line.includes('p2p:') && this.seen.has('diagnostic')) {
          if (count(rank[2], MAX_COUNT) !== this.values.get('ranks')) ambiguous();
        } else {
          const report = serving ? 'serving' : selection ? 'selection' : rankInfo ? 'diagnostic' : `device${Number(rank[1])}`;
          this.ranks(rank[2], report);
        }
      }
    }
    if (line.startsWith('TF_GLM_KV_SHARD=')) {
      this.select('TensorFold');
      const flag = /^TF_GLM_KV_SHARD=([01])$/.exec(line);
      if (!flag) invalid();
      this.set('shard', Number(flag[1]));
    }
    if (selection) {
      if (line.includes('glm kv selection: pool pages;')) this.set('paged', 1, 'layout');
      else if (line.includes('glm kv selection: window per stream;')) this.set('paged', 0, 'layout');
      else invalid();
    }
    if (serving) {
      const limit = /;\s*context:\s*([\d,]+);\s*loaded in \d+(?:\.\d+)?s\b/.exec(line);
      if (!limit) invalid();
      once(line, /;\s*context:/g);
      this.set('context', count(limit[1], MAX_CONTEXT));
    }
    if (!once(line, /\bstreams? at once\b/g)) return;
    this.select('TensorFold');
    const streams = /(?:^|;\s*|\]\s*)([\d,]+) streams? at once,/.exec(line);
    if (!streams) invalid();
    this.set('streams', count(streams[1], MAX_COUNT));
    const pages = once(line, /\btaking ([\d,]+) pages of ([\d,]+) rows\b/g);
    const window = once(line, /\bat a ([\d,]+)-token window\b/g);
    if (window) this.set('context', count(window[1], MAX_CONTEXT), 'window');
    if (pages) {
      if (line.includes('each at a ')) ambiguous();
      this.set('paged', 1, 'allocation');
      this.set('pages', count(pages[1], MAX_POOL));
      this.set('block', count(pages[2], MAX_COUNT));
    } else if (window && /\beach at a [\d,]+-token window\b/.test(line)) {
      this.set('paged', 0, 'allocation');
    } else invalid();
  }

  line(raw: string) {
    if (raw.length > MAX_LINE) invalid();
    // eslint-disable-next-line no-control-regex
    const plain = raw.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '');
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/.test(plain)) invalid();
    if (plain.length < 7) return;
    const line = plain.trim();
    const v = /^(?:.{0,300}\[[\w./-]+\.py:\d+\]\s*|\[vLLM\]\s*|vLLM:\s*)?((?:GPU KV cache size\b|Maximum concurrency for |non-default args\b|Initializing a V1 LLM engine).*)$/.exec(line);
    if (v?.[1]) this.vllm(v[1]);
    else if (line.endsWith('llama_context: constructing llama_context')) {
      this.select('llama.cpp');
      this.set('construct', 1);
    } else if (line.includes('n_ctx') || line.includes('n_seq_max')) this.llama(line);
    else if (line.includes('tensorfold') || line.includes('TensorFold') || line.includes('glm kv selection:') ||
             line.includes('TF_GLM_KV_SHARD=') || line.includes('streams at once') || line.startsWith('info:')) this.tensorfold(line);
  }

  result(): EngineReport {
    const fields = this.values;
    const context = fields.get('context');
    const ranks = fields.get('ranks');
    if (this.engine === 'vLLM') {
      const pool = fields.get('pool');
      if (!context || !pool) invalid();
      if (fields.has('configured') && fields.get('configured') !== context) ambiguous();
      if (ranks && (fields.get('nnodes') ?? 1) > ranks) topology();
      const sequences = Math.min(fields.get('max_num_active_seqs') ?? Infinity, fields.get('max_num_seqs') ?? Infinity);
      const packed1214 = this.packed1214();
      // A group-aware equivalent token count may include a fixed allocation per request.
      // Dividing it by a shorter context or rounding it in physical blocks is unsafe.
      return { engine: this.engine, context, pool, ...(ranks && { ranks }),
        ...(packed1214 && { packed1214 }),
        ...(Number.isFinite(sequences) && { sequences }), wholeWindows: true, partitions: 1, block: 1 };
    }
    if (this.engine === 'llama.cpp') {
      const sequences = fields.get('n_seq_max');
      const per = fields.get('n_ctx_per_seq');
      const total = fields.get('n_ctx');
      const slot = fields.get('slot');
      if (!sequences || !per || !total || per > total || (slot && slot > per)) invalid();
      const capacity = Math.min(slot ?? per, Math.floor(total / sequences));
      if (!capacity || capacity > MAX_CONTEXT) invalid();
      return { engine: this.engine, sequences, context: capacity, pool: sequences * capacity, partitions: sequences, block: 1, wholeWindows: false };
    }
    if (this.engine === 'TensorFold') {
      if (!context || !this.seen.has('context')) invalid();
      const base = { engine: this.engine, context, ...(ranks && { ranks }), wholeWindows: false };
      const sequences = fields.get('streams');
      // Some engines report only a prompt cache and no resident KV allocation.
      if (!sequences) return base;
      if (!fields.get('paged')) {
        if (fields.get('shard')) ambiguous();
        return { ...base, sequences, pool: context * sequences, partitions: sequences, block: 1 };
      }
      const pages = fields.get('pages');
      const block = fields.get('block');
      if (!pages || !block || pages * block > MAX_POOL) invalid();
      const shard = fields.get('shard');
      if (shard && ranks === 1) ambiguous();
      const partitions = shard === 0 ? 1 : shard === 1 && ranks === 2 ? 2 : undefined;
      return { ...base, sequences, pool: pages * block, block, ...(partitions && { partitions }) };
    }
    throw new ReportError('No supported startup report found. Select a vLLM, llama.cpp or TensorFold log.');
  }
}

/** Process a bounded UTF-8 file incrementally, without network access or executing any log content. */
export async function readEngineReport(file: File): Promise<EngineReport> {
  try {
    if (!/\.(?:log|txt)$/i.test(file.name) || !file.size || file.size > MAX_FILE) {
      throw new ReportError('Select a nonempty .log or .txt startup report up to 16 MiB.');
    }
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const startup = new Startup();
    let carry = '';
    for (let offset = 0; offset < file.size; offset += 65536) {
      const end = Math.min(offset + 65536, file.size);
      const bytes = await file.slice(offset, end).arrayBuffer();
      if (bytes.byteLength !== end - offset) invalid();
      const text = carry + decoder.decode(bytes, { stream: end < file.size });
      let start = 0;
      for (const match of text.matchAll(/[\r\n]+/g)) {
        if (match.index !== start) startup.line(text.slice(start, match.index));
        start = match.index + match[0].length;
      }
      carry = text.slice(start);
      if (carry.length > MAX_LINE) invalid();
    }
    if (carry) startup.line(carry);
    return startup.result();
  } catch (error) {
    if (error instanceof ReportError) throw error;
    throw new Error('Could not read the startup report. Select one UTF-8 text file.');
  }
}
