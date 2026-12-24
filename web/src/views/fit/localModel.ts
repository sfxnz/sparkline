import type { ModelFacts, ModelShape } from '../../lib/types';

const MIB = 2 ** 20;
const decoder = new TextDecoder('utf-8', { fatal: true });
const unsupported = 'Select a complete model with uniform attention layers, or enter its details manually.';
const invalidGguf = 'The GGUF header or tensor directory is incomplete or invalid.';
const auxiliary = /(?:^|[_.-])(adapter|draft|dflash|lora|mmproj|mtp)(?:[_.-]|$)/i;
const invalidHybrid = 'The Qwen text layer layout or recurrent state dimensions are missing or inconsistent.';

function whole(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 0x7fffffff) {
    throw new Error(`Missing or invalid ${name}. ${unsupported}`);
  }
  return value;
}

function shape(layers: unknown, heads: unknown, kvHeads: unknown, width: unknown, hidden: unknown, context: unknown): ModelShape {
  const num_layers = whole(layers, 'layer count');
  const num_kv_heads = whole(kvHeads ?? heads, 'KV head count');
  const head_dim = whole(width ?? whole(hidden, 'embedding size') / whole(heads, 'attention heads'), 'attention head size');
  if ((heads != null && whole(heads, 'attention heads') % num_kv_heads) || !Number.isSafeInteger(num_layers * num_kv_heads * head_dim * 4)) {
    throw new Error(`Inconsistent attention dimensions. ${unsupported}`);
  }
  return {
    num_layers, num_kv_heads, head_dim, head_dim_worked_out: width == null,
    max_context: context == null ? null : whole(context, 'model context length'),
  };
}

// Qwen3.5 and Qwen3-Next text generation, without speculative decoding. Only the full attention
// layers carry KV. A linear layer stores convolution history and a recurrent
// matrix per sequence, both modelled as float32 even with quantized KV.
// llama.cpp src/models/qwen{35,35moe,3next}.cpp and llama-hparams.cpp n_embd_r(), n_embd_s().
function qwenHybrid(layers: number, params: {
  interval: unknown; recurrent: unknown; kernel: unknown; groups: unknown; state: unknown; rank: unknown; inner: unknown;
}, verifyLayer?: (layer: number, recurrent: boolean) => boolean): NonNullable<ModelShape['hybrid']> {
  const { recurrent } = params;
  const every = params.interval === undefined ? null : whole(params.interval, 'full attention interval');
  if (layers > 1024 || (every === null && recurrent === undefined) || (every && (every < 2 || layers % every))) {
    throw new Error(invalidHybrid);
  }
  if (recurrent !== undefined && (!Array.isArray(recurrent) || recurrent.length !== layers)) throw new Error(invalidHybrid);
  let attention_layers = 0;
  for (let i = 0; i < layers; i++) {
    const expected = every === null ? null : (i + 1) % every !== 0;
    const linear: unknown = Array.isArray(recurrent) ? recurrent[i] : expected;
    if (typeof linear !== 'boolean' || (expected !== null && linear !== expected) || (verifyLayer && !verifyLayer(i, linear))) {
      throw new Error(invalidHybrid);
    }
    if (!linear) attention_layers++;
  }
  const kernel = whole(params.kernel, 'linear convolution width');
  const groups = whole(params.groups, 'linear key heads');
  const state = whole(params.state, 'linear head dimension');
  const rank = whole(params.rank, 'linear value heads');
  const inner = whole(params.inner, 'linear inner size');
  if (!attention_layers || attention_layers === layers || rank % groups || inner !== rank * state ||
      Math.max(rank, groups, kernel, state) > 65536) throw new Error(invalidHybrid);
  const convolution = (kernel - 1) * (inner + 2 * groups * state);
  const matrix = state * inner;
  if (convolution > 0xffffffff || matrix > 0xffffffff) throw new Error(invalidHybrid);
  return { attention_layers, state_bytes_per_stream: (layers - attention_layers) * (convolution + matrix) * 4 };
}

// GGUF v2/v3, little endian. Metadata can follow a large tokenizer. Read a page at a time,
// skipping the contents of strings and fixed-width arrays that aren't sizing inputs.
// https://github.com/ggml-org/ggml/blob/master/docs/gguf.md
const widths = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];
const STRING = 8;
const ARRAY = 9;

class Header {
  private readonly file: File;
  private data = new DataView(new ArrayBuffer(0));
  private base = 0;
  private stringsLeft = 1_000_000;
  pos = 0;

  constructor(file: File) { this.file = file; }

  private async ensure(bytes: number) {
    if (this.pos + bytes > this.file.size - 1) throw new Error(invalidGguf);
    if (this.pos + bytes > 16 * MIB) throw new Error('GGUF metadata exceeds the 16 MiB limit.');
    if (this.pos + bytes <= this.base + this.data.byteLength) return;
    this.base = this.pos;
    const end = Math.min(this.pos + 65536, this.file.size - 1, 16 * MIB);
    this.data = new DataView(await this.file.slice(this.pos, end).arrayBuffer());
  }

  private take(bytes: number): number {
    const offset = this.pos - this.base;
    this.pos += bytes;
    return offset;
  }

  private u64(): number {
    const n = Number(this.data.getBigUint64(this.take(8), true));
    if (!Number.isSafeInteger(n)) throw new Error(invalidGguf);
    return n;
  }

  async integer(bytes: 4 | 8): Promise<number> {
    await this.ensure(bytes);
    return bytes === 8 ? this.u64() : this.data.getUint32(this.take(4), true);
  }

  async text(): Promise<string> {
    const n = await this.integer(8);
    if (n < 1 || n > 1024) throw new Error(invalidGguf);
    await this.ensure(n);
    return decoder.decode(new Uint8Array(this.data.buffer, this.take(n), n));
  }

  async value(key: string): Promise<unknown> {
    const type = await this.integer(4);
    const element = type === ARRAY ? await this.integer(4) : type;
    const count = type === ARRAY ? await this.integer(8) : 1;
    if (type === ARRAY && element === 7 && key.endsWith('.attention.recurrent_layers')) {
      if (count < 1 || count > 1024) throw new Error(invalidHybrid);
      await this.ensure(count);
      return Array.from({ length: count }, () => {
        const flag = this.data.getUint8(this.take(1));
        if (flag > 1) throw new Error(invalidHybrid);
        return flag === 1;
      });
    }
    if (element === STRING) {
      if (type === STRING && (key === 'general.architecture' || key === 'general.type')) return this.text();
      this.stringsLeft -= count;
      if (this.stringsLeft < 0) throw new Error('Too many GGUF string entries.');
      for (let i = 0; i < count; i++) {
        if (this.pos + 8 > this.base + this.data.byteLength) await this.ensure(8);
        this.take(this.u64());
      }
    } else {
      const size = widths[element];
      if (!size) throw new Error('Unknown or nested GGUF metadata type.');
      if (type === ARRAY) this.take(size * count);
      else {
        await this.ensure(size);
        if (type === 0) return this.data.getUint8(this.take(1));
        if (type === 2) return this.data.getUint16(this.take(2), true);
        if (type === 4) return this.data.getUint32(this.take(4), true);
        if (type === 10) return this.u64();
        if (type === 5) return this.data.getInt32(this.take(4), true); // split.tensors.count
        this.take(size);
      }
    }
    // Distinguish "present, unsupported type" from an absent field with a legitimate default.
    return false;
  }
}

// Block sizes (elements, bytes) for the on-disk GGML tensor types, indexed by type ID.
// https://github.com/ggml-org/llama.cpp/blob/master/gguf-py/gguf/constants.py (GGML_QUANT_SIZES)
const blocks: Record<number, [number, number]> = {
  0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 9: [32, 36],
  10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176], 14: [256, 210], 15: [256, 292],
  16: [256, 66], 17: [256, 74], 18: [256, 98], 19: [256, 50], 20: [32, 18], 21: [256, 110],
  22: [256, 82], 23: [256, 136], 24: [1, 1], 25: [1, 2], 26: [1, 4], 27: [1, 8], 28: [1, 8],
  29: [256, 56], 30: [1, 2], 34: [256, 54], 35: [256, 66], 39: [32, 17], 40: [64, 36],
  41: [128, 18], 42: [64, 18], 43: [1, 1], 143: [128, 28],
};

async function checkTensors(header: Header, count: number, alignment: number, size: number) {
  if (alignment > 65536 || (alignment & (alignment - 1))) throw new Error(invalidGguf);
  const names = new Set<string>();
  const align = (n: number) => Math.ceil(n / alignment) * alignment;
  let end = 0;
  for (let i = 0; i < count; i++) {
    const name = await header.text();
    const dims = await header.integer(4);
    if (names.has(name) || dims < 1 || dims > 4) throw new Error(invalidGguf);
    if (auxiliary.test(name) || name === 'd2t' || name.includes('.nextn.')) throw new Error(unsupported);
    names.add(name);
    const row = await header.integer(8);
    let elements = row;
    for (let d = 1; d < dims; d++) elements *= await header.integer(8);
    const block = blocks[await header.integer(4)];
    if (!block) throw new Error('Unsupported GGUF tensor type.');
    const offset = await header.integer(8);
    if (!elements || !Number.isSafeInteger(elements) || row % block[0] || offset !== align(end)) throw new Error(invalidGguf);
    end = offset + elements / block[0] * block[1];
  }
  if (align(header.pos) + end > size) throw new Error(invalidGguf);
  return names;
}

async function readGguf(file: File): Promise<ModelShape> {
  const h = new Header(file);
  if (await h.integer(4) !== 0x46554747 || ![2, 3].includes(await h.integer(4))) {
    throw new Error('Select a little-endian GGUF version 2 or 3 file.');
  }
  const tensors = await h.integer(8);
  const count = await h.integer(8);
  if (!tensors || tensors > 65536 || !count || count > 4096) throw new Error(invalidGguf);
  const fields = new Map<string, unknown>();
  for (let i = 0; i < count; i++) {
    const key = await h.text();
    if (fields.has(key)) throw new Error('Duplicate GGUF metadata key.');
    if (/^(adapter|draft|dflash)\.|\.(key_length|value_length)_(swa|mla)|\.mtp[_.]/.test(key)) throw new Error(unsupported);
    fields.set(key, await h.value(key));
  }
  const arch = fields.get('general.architecture');
  const mixed = arch === 'qwen35' || arch === 'qwen35moe' || arch === 'qwen3next';
  if (typeof arch !== 'string' || (!mixed && !['llama', 'qwen2', 'qwen2moe', 'qwen3', 'qwen3moe'].includes(arch)) ||
      (fields.get('general.type') ?? 'model') !== 'model') throw new Error(`Unsupported GGUF architecture or model type. ${unsupported}`);
  if ((fields.get('split.count') ?? 1) !== 1 || (fields.get('split.no') ?? 0) !== 0 ||
      (fields.get('split.tensors.count') ?? tensors) !== tensors || /-\d+-of-\d+\.gguf$/i.test(file.name)) {
    throw new Error('Split GGUF files cannot be sized. Select a single complete GGUF.');
  }
  const get = (key: string) => fields.get(`${arch}.${key}`);
  if ((get('nextn_predict_layers') ?? 0) !== 0 || get('pooling_type') !== undefined) throw new Error(unsupported);
  if (!mixed && (get('attention.recurrent_layers') !== undefined || get('ssm.state_size') !== undefined)) throw new Error(unsupported);
  const heads = whole(get('attention.head_count'), 'attention heads');
  const hidden = whole(get('embedding_length'), 'embedding size');
  const k = get('attention.key_length');
  const v = get('attention.value_length');
  if ((k ?? hidden / heads) !== (v ?? hidden / heads)) throw new Error('Different key and value head lengths cannot be sized.');
  const result = shape(get('block_count'), heads, get('attention.head_count_kv'), k ?? v, hidden, whole(get('context_length'), 'context length'));
  const names = await checkTensors(h, tensors, whole(fields.get('general.alignment') ?? 32, 'alignment'), file.size);
  if (mixed) {
    if (k === undefined || v === undefined || get('attention.head_count_kv') === undefined ||
        Math.max(heads, result.head_dim) > 65536) throw new Error(invalidHybrid);
    result.hybrid = qwenHybrid(result.num_layers, {
      interval: get('full_attention_interval'), recurrent: get('attention.recurrent_layers'),
      kernel: get('ssm.conv_kernel'), groups: get('ssm.group_count'), state: get('ssm.state_size'),
      rank: get('ssm.time_step_rank'), inner: get('ssm.inner_size'),
    }, (i, linear) => names.has(`blk.${i}.ssm_conv1d.weight`) === linear && names.has(`blk.${i}.attn_k_norm.weight`) === !linear);
  }
  return result;
}

type ObjectMap = Record<string, unknown>;
const object = (v: unknown): v is ObjectMap => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseJson(bytes: ArrayBuffer): ObjectMap {
  const decoded: unknown = JSON.parse(decoder.decode(bytes));
  if (!object(decoded)) throw new Error('Expected a JSON object in the model metadata.');
  return decoded;
}

async function readJson(blob: Blob, limit: number): Promise<ObjectMap> {
  if (blob.size > limit) throw new Error('Model metadata is too large to inspect here.');
  return parseJson(await blob.arrayBuffer());
}

// Match the vetted model_type / architectures pairs in console/fit.py. Local files have no
// trusted repo identity, so we cannot resolve pointers to another model or custom code.
const architectures = new Map([
  ['gemma2', 'Gemma2'], ['gpt_neox', 'GPTNeoX'], ['granite', 'Granite'], ['llama', 'Llama'],
  ['mistral', 'Mistral'], ['mixtral', 'Mixtral'], ['olmo2', 'Olmo2'], ['olmoe', 'Olmoe'],
  ['phi', 'Phi'], ['phi3', 'Phi3'], ['qwen2', 'Qwen2'], ['qwen2_moe', 'Qwen2Moe'],
  ['qwen3', 'Qwen3'], ['qwen3_moe', 'Qwen3Moe'], ['starcoder2', 'Starcoder2'],
]);

const mtpFields: Record<'single' | 'qwen' | 'deepseek', string[]> = {
  single: [],
  qwen: ['mtp_num_hidden_layers', 'mtp_use_dedicated_embeddings'],
  deepseek: ['mtp_experts', 'mtp_experts_start_layer'],
};

function checkConfig(config: ObjectMap, layout: keyof typeof mtpFields = 'single', depth = 0) {
  if (depth > 32) throw new Error('Model config is nested too deeply.');
  for (const [key, val] of Object.entries(config)) {
    if (['num_target_layers', 'target_layer_ids', 'draft_vocab_size', 'target_hidden_size', 'target_model_type',
      'base_model_name_or_path', 'peft_type', 'auto_map', 'nextn_predict_layers', 'speculative_config'].includes(key) ||
      (layout === 'deepseek' && /^(?:adapters?|peft|lora)(?:_|$)/i.test(key)) ||
      ((layout === 'single' || depth !== 0) && (key === 'vision_config' || key === 'text_config')) ||
      (key.startsWith('mtp_') && !(depth === 1 && mtpFields[layout].includes(key)))) {
      throw new Error(`Custom code, draft models, adapters and multiple model components cannot be sized. ${unsupported}`);
    }
    if (key === '_name_or_path' && typeof val === 'string') continue;
    const pending: unknown[] = [val];
    while (pending.length) {
      const v = pending.pop();
      if (Array.isArray(v)) {
        for (const entry of v) pending.push(entry);
      } else if (object(v)) checkConfig(v, layout, depth + 1);
      else if (typeof v === 'string' && /^[\w.-]+\/[\w.-]+$/.test(v.trim())) throw new Error('Model config references another repository.');
    }
  }
}

function checkLayerSettings(config: ObjectMap, dimensions: ModelShape) {
  for (const [key, v] of Object.entries(config)) {
    if (key.endsWith('token_id') || key.endsWith('token_ids') || (key === 'layer_types' && dimensions.hybrid)) continue;
    if ((Array.isArray(v) && v.length === dimensions.num_layers && v.some((x) => x !== v[0])) ||
        (object(v) && Object.keys(v).some((k) => /^\d+$/.test(k) && Number(k) < dimensions.num_layers))) {
      throw new Error(`Per-layer settings are unsupported. ${unsupported}`);
    }
  }
}

function qwenConfig(config: ObjectMap, names: Set<string>): ModelShape {
  if (config.model_type === 'qwen3_next') {
    checkConfig(config);
    if (!Array.isArray(config.architectures) || config.architectures.length !== 1 ||
        config.architectures[0] !== 'Qwen3NextForCausalLM') throw new Error(invalidHybrid);
    return hybridTextShape(config, names, 'model');
  }
  checkConfig(config, 'qwen');
  const type = config.model_type === 'qwen3_5_moe' ? 'qwen3_5_moe' : 'qwen3_5';
  const architecture = type === 'qwen3_5_moe' ? 'Qwen3_5MoeForConditionalGeneration' : 'Qwen3_5ForConditionalGeneration';
  const text = config.text_config;
  const vision = config.vision_config;
  if (config.model_type !== type || !Array.isArray(config.architectures) || config.architectures.length !== 1 ||
      config.architectures[0] !== architecture || !object(text) || text.model_type !== `${type}_text` ||
      (vision !== undefined && (!object(vision) || vision.model_type !== type)) ||
      ['num_hidden_layers', 'num_key_value_heads', 'head_dim', 'max_position_embeddings', 'layer_types'].some((key) => key in config)) {
    throw new Error(invalidHybrid);
  }
  // The official checkpoints bundle an optional MTP head outside num_hidden_layers.
  // Count all file bytes, including vision and MTP weights, but no extra decoding lanes.
  if (!Array.isArray(text.layer_types) ||
      (text.mtp_num_hidden_layers !== undefined && text.mtp_num_hidden_layers !== 0 && text.mtp_num_hidden_layers !== 1) ||
      (text.mtp_use_dedicated_embeddings !== undefined && text.mtp_use_dedicated_embeddings !== false) ||
      (text.mtp_num_hidden_layers === 1 && text.mtp_use_dedicated_embeddings !== false)) throw new Error(invalidHybrid);
  return hybridTextShape(text, names, 'model.language_model');
}

function hybridTextShape(text: ObjectMap, names: Set<string>, root: string): ModelShape {
  if (text.full_attention_interval === undefined || (text.mamba_ssm_dtype !== undefined && text.mamba_ssm_dtype !== 'float32') ||
      text.linear_key_head_dim !== text.linear_value_head_dim) throw new Error(invalidHybrid);
  const heads = whole(text.num_attention_heads, 'attention heads');
  const dimensions = shape(text.num_hidden_layers, heads,
    whole(text.num_key_value_heads, 'KV heads'), whole(text.head_dim, 'head size'), whole(text.hidden_size, 'embedding size'),
    whole(text.max_position_embeddings, 'context length'));
  if (Math.max(heads, dimensions.head_dim) > 65536) throw new Error(invalidHybrid);
  const types: unknown = text.layer_types;
  if (types !== undefined && (!Array.isArray(types) || types.length !== dimensions.num_layers ||
      types.some((v) => v !== 'linear_attention' && v !== 'full_attention'))) throw new Error(invalidHybrid);
  dimensions.hybrid = qwenHybrid(dimensions.num_layers, {
    interval: text.full_attention_interval, recurrent: Array.isArray(types) ? types.map((v) => v === 'linear_attention') : undefined,
    kernel: text.linear_conv_kernel_dim, groups: text.linear_num_key_heads, state: text.linear_key_head_dim,
    rank: text.linear_num_value_heads,
    inner: whole(text.linear_value_head_dim, 'linear value width') * whole(text.linear_num_value_heads, 'linear value heads'),
  }, (i, linear) => {
    const prefix = `${root}.layers.${i}`;
    const full = names.has(`${prefix}.self_attn.k_proj.weight`) || names.has(`${prefix}.self_attn.k_norm.weight`);
    return names.has(`${prefix}.linear_attn.conv1d.weight`) === linear && full === !linear;
  });
  checkLayerSettings(text, dimensions);
  return dimensions;
}

function configShape(config: ObjectMap): ModelShape {
  checkConfig(config);
  const type = config.model_type;
  const arch = typeof type === 'string' ? architectures.get(type) : null;
  if (!arch || !Array.isArray(config.architectures) || config.architectures.length !== 1 ||
      config.architectures[0] !== `${arch}ForCausalLM`) throw new Error(`Unsupported safetensors architecture. ${unsupported}`);
  if ((type === 'qwen3' || type === 'gemma2') && config.head_dim == null) throw new Error('This model needs head_dim in config.json.');
  const dimensions = shape(config.num_hidden_layers, config.num_attention_heads, config.num_key_value_heads,
    config.head_dim, config.hidden_size, config.max_position_embeddings);
  checkLayerSettings(config, dimensions);
  return dimensions;
}

const incomplete = 'Select config.json and all the safetensors files for one model, including its index when available.';

async function indexedShards(index: File, files: File[]): Promise<ObjectMap> {
  const { weight_map: map } = await readJson(index, 8 * MIB);
  if (!object(map)) throw new Error('The safetensors index has no weight map.');
  const names = new Set(Object.values(map));
  if (names.size !== files.length || files.some((f) => !names.has(f.name))) {
    throw new Error(`The selection is missing an indexed shard or contains extra weights. ${incomplete}`);
  }
  return map;
}

function completeFamily(files: File[]): boolean {
  if (files.length === 1 && files[0]?.name === 'model.safetensors') return true;
  const seen = new Set<number>();
  let stem: string | undefined;
  for (const file of files) {
    const shard = /^(model(?:\.safetensors)?)-(\d+)-of-(\d+)\.safetensors$/.exec(file.name);
    if (!shard || Number(shard[3]) !== files.length || Number(shard[2]) < 1 || Number(shard[2]) > files.length) return false;
    stem ??= shard[1];
    if (stem !== shard[1]) return false;
    seen.add(Number(shard[2]));
  }
  return seen.size === files.length;
}

// Safetensors stores a length-prefixed JSON directory. Check its declared data range
// against the actual file length, and the tensor names against the selected index.
async function checkShards(files: File[], index: ObjectMap | null, bundledMtp: boolean) {
  const seen = new Set<string>();
  let left = 16 * MIB;
  const invalid = 'Incomplete or invalid safetensors file. Check the local download.';
  for (const file of files) {
    if (file.size <= 9) throw new Error(invalid);
    const length = Number(new DataView(await file.slice(0, 8).arrayBuffer()).getBigUint64(0, true));
    if (!length || length + 8 >= file.size) throw new Error(invalid);
    const header = await readJson(file.slice(8, 8 + length), left);
    left -= length;
    const ranges: [number, number][] = [];
    for (const [key, entry] of Object.entries(header)) {
      if (key === '__metadata__') continue;
      const mtp = bundledMtp && /^mtp\.(layers\.0\.|(fc|norm|pre_fc_norm_embedding|pre_fc_norm_hidden)\.weight$)/.test(key);
      if (auxiliary.test(mtp ? key.slice(4) : key)) throw new Error(unsupported);
      if (seen.has(key) || (index && (!Object.hasOwn(index, key) || index[key] !== file.name))) {
        throw new Error(`Duplicate or unindexed tensors. ${incomplete}`);
      }
      if (!key || !object(entry) || typeof entry.dtype !== 'string' || !entry.dtype ||
          !Array.isArray(entry.shape) || entry.shape.some((n: unknown) => typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) ||
          !Array.isArray(entry.data_offsets) || entry.data_offsets.length !== 2) throw new Error(invalid);
      const [start, end] = entry.data_offsets as unknown[];
      if (typeof start !== 'number' || typeof end !== 'number' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || end < start) throw new Error(invalid);
      ranges.push([start, end]);
      seen.add(key);
    }
    let offset = 0;
    for (const [start, end] of ranges.sort(([a, x], [b, y]) => a - b || x - y)) {
      if (start !== offset) throw new Error(invalid);
      offset = end;
    }
    if (offset !== file.size - 8 - length) throw new Error(invalid);
  }
  if (index && seen.size !== Object.keys(index).length) throw new Error(`Missing indexed tensors. ${incomplete}`);
  return seen;
}

function checkSelection(files: readonly File[]) {
  if (!files.length || files.length > 1024) throw new Error('Select one GGUF or up to 1,024 files for one safetensors model.');
  const names = new Set<string>();
  for (const file of files) {
    if (!file.name || file.name.startsWith('.') || /[/\\]/.test(file.name) || names.has(file.name.toLowerCase()) ||
        !Number.isSafeInteger(file.size) || file.size < 1 || auxiliary.test(file.name)) {
      throw new Error('Remove hidden, duplicate, empty, draft or adapter files. Select only one complete model.');
    }
    names.add(file.name.toLowerCase());
  }
}

// Raw config.json digests from the 1214 release and its 3-bit EXL3 conversion.
// They identify the configuration only. Cache capacity still requires engine evidence.
const deepSeek1214 = {
  native: '8be45ce0476004a3f529fd896115a4a2e800a129ad2d3ec05b16050f52e21879',
  exl3: '1c078b3760f93676daf05b4b42335c1720bd4c15837bbe70dc9e8d3d5bbc9599',
};

/** Suggest a DeepSeek profile locally, without opening weights or the tensor index. */
export async function inspectDeepSeek(files: readonly File[]): Promise<'exl3' | 'native' | 'related' | null> {
  let bytes: ArrayBuffer;
  let config: ObjectMap;
  try {
    checkSelection(files);
    const file = files.find((f) => f.name === 'config.json');
    if (!file || file.size > MIB || files.some((f) => f !== file && f.name !== 'model.safetensors.index.json' &&
        !/^model(?:-\d+-of-\d+)?\.safetensors$/.test(f.name))) return null;
    bytes = await file.arrayBuffer();
    config = parseJson(bytes);
    if (config.model_type !== 'deepseek_v41' || !Array.isArray(config.architectures) ||
        config.architectures.length !== 1 || config.architectures[0] !== 'DeepseekV41ForCausalLM') return null;
    checkConfig(config, 'deepseek');
  } catch {
    return null;
  }
  const text = config.text_config;
  const vision = config.vision_config;
  const quant = config.quantization_config;
  if (!object(text) || text.model_type !== 'deepseek_v41_text' ||
      (vision !== undefined && (!object(vision) || vision.model_type !== 'deepseek_v41_vision'))) return null;
  // The 1017 checkpoint and other conversions can share the architecture and dimensions.
  if (!object(vision) || !object(quant) || text.num_hidden_layers !== 40 || text.num_nextn_predict_layers !== 3 ||
      text.num_attention_heads !== 64 || text.num_key_value_heads !== 1 || text.head_dim !== 512 ||
      text.max_position_embeddings !== 1048576 || text.sliding_window !== 128 || text.index_topk !== 512 ||
      !Array.isArray(text.compress_ratios) || text.compress_ratios.length !== 43 ||
      text.compress_ratios.some((v, i) => v !== (i < 2 || i >= 40 ? 0 : i < 20 ? 2 : 1))) return 'related';
  const variant = quant.quant_method === 'exl3' && quant.bits === 3 && quant.routed_bpw === 2.779991 ? 'exl3'
    : quant.quant_method === 'fp8' && quant.expert_dtype === 'fp4' ? 'native' : null;
  if (!variant) return 'related';
  try {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return hex === deepSeek1214[variant] ? variant : 'related';
  } catch {
    // SubtleCrypto can be unavailable on a LAN console served over HTTP.
    return 'related';
  }
}

/** Reads only explicitly selected files. The label is for local display and stays out of ModelFacts. */
export async function readLocalModel(files: readonly File[]): Promise<{ label: string; facts: ModelFacts }> {
  checkSelection(files);
  const first = files[0];
  try {
    if (first && files.length === 1 && /\.gguf$/i.test(first.name)) {
      return { label: first.name, facts: { ...await readGguf(first), repo: null, weights_bytes: first.size, weights_upper_bound: false } };
    }
    const config = files.find((f) => f.name === 'config.json');
    const shards = files.filter((f) => f.name.endsWith('.safetensors'));
    const index = files.find((f) => f.name.endsWith('.safetensors.index.json'));
    if (!config || !shards.length || files.length !== shards.length + (index ? 2 : 1) || (!index && !completeFamily(shards))) {
      throw new Error(incomplete);
    }
    const metadata = await readJson(config, MIB);
    const qwen = ['qwen3_5', 'qwen3_5_moe', 'qwen3_next'].some((type) => metadata.model_type === type);
    const bundledMtp = qwen && object(metadata.text_config) && metadata.text_config.mtp_num_hidden_layers === 1;
    const tensors = await checkShards(shards, index ? await indexedShards(index, shards) : null, bundledMtp);
    const dimensions = qwen ? qwenConfig(metadata, tensors) : configShape(metadata);
    const weights_bytes = shards.reduce((sum, f) => sum + f.size, 0);
    if (!Number.isSafeInteger(weights_bytes)) throw new Error('The selected weights exceed the supported size.');
    return {
      label: shards.length === 1 ? shards[0]?.name ?? 'model.safetensors' : `config.json and ${shards.length} safetensors shards`,
      facts: { ...dimensions, repo: null, weights_bytes, weights_upper_bound: !index && shards.length > 1 },
    };
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError || error instanceof DOMException) {
      throw new Error('Could not read local model metadata. Check the file format and select the model again.');
    }
    throw error;
  }
}
