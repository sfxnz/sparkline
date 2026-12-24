import { inspectDeepSeek, readLocalModel } from './localModel';

function integer(value: number, bytes = 4) {
  const data = new DataView(new ArrayBuffer(bytes));
  if (bytes === 8) data.setBigUint64(0, BigInt(value), true);
  else if (bytes === 4) data.setUint32(0, value, true);
  else data.setUint16(0, value, true);
  return data.buffer;
}

const u64 = (n: number) => integer(n, 8);
const text = (s: string) => new Blob([u64(new Blob([s]).size), s]);
type Field = [number, BlobPart];
const string = (s: string): Field => [8, text(s)];
const uint = (n: number): Field => [4, integer(n)];
const strings = (...values: string[]): Field => [9, new Blob([integer(8), u64(values.length), ...values.map(text)])];

function gguf(opts: {
  version?: number; arch?: string; name?: string; fields?: Record<string, Field | null>; duplicate?: boolean;
  tensorType?: number; size?: number; offset?: number; count?: number; magic?: string; tensors?: string[];
} = {}) {
  const arch = opts.arch ?? 'qwen3moe';
  const fields: Record<string, Field | null> = {
    'general.architecture': string(arch),
    'general.type': string('model'),
    [`${arch}.block_count`]: uint(48),
    [`${arch}.context_length`]: uint(262144),
    [`${arch}.embedding_length`]: uint(2048),
    [`${arch}.attention.head_count`]: uint(32),
    [`${arch}.attention.head_count_kv`]: uint(4),
    [`${arch}.attention.key_length`]: uint(128),
    [`${arch}.attention.value_length`]: uint(128),
    ...opts.fields,
  };
  const entries = Object.entries(fields);
  if (opts.duplicate) entries.push(['general.architecture', string(arch)]);
  const kv = entries.flatMap(([key, field]) => field ? [new Blob([text(key), integer(field[0]), field[1]])] : []);
  const tensors = opts.tensors ?? ['token_embd.weight'];
  const header = new Blob([
    opts.magic ?? 'GGUF', integer(opts.version ?? 3), u64(opts.count ?? tensors.length), u64(kv.length), ...kv,
    ...tensors.flatMap((t, i) => [text(t), integer(1), u64(256), integer(opts.tensorType ?? 0), u64(opts.offset ?? i * 1024)]),
  ]);
  return new File([header, new Uint8Array((32 - header.size % 32) % 32), new Uint8Array(opts.size ?? tensors.length * 1024)], opts.name ?? 'coder.gguf');
}

describe('local GGUF', () => {
  it.each(['qwen2', 'qwen2moe', 'qwen3', 'qwen3moe', 'llama'])('reads %s and uses explicit KV widths', async (arch) => {
    const model = gguf({ arch });
    expect(await readLocalModel([model])).toEqual({
      label: model.name,
      facts: {
        repo: null, weights_bytes: model.size, weights_upper_bound: false, num_layers: 48, num_kv_heads: 4,
        head_dim: 128, head_dim_worked_out: false, max_context: 262144,
      },
    });
  });

  it('supports missing KV heads and derives both head widths in a v2 file', async () => {
    const model = gguf({ arch: 'llama', version: 2, fields: {
      'general.type': null,
      'llama.attention.head_count_kv': null,
      'llama.attention.key_length': null,
      'llama.attention.value_length': null,
      'llama.context_length': [10, u64(131072)],
    } });
    expect((await readLocalModel([model])).facts).toMatchObject({
      num_kv_heads: 32, head_dim: 64, head_dim_worked_out: true, max_context: 131072,
    });
  });

  it('bounds slices, skips tokenizer arrays across page boundaries, and never fetches or reads the full file', async () => {
    const model = gguf({ size: 2 ** 20, fields: {
      'tokenizer.ggml.tokens': strings('s'.repeat(66000), 'é', 'end'),
      'tokenizer.ggml.scores': [9, new Blob([integer(6), u64(30000), new Uint8Array(120000)])],
      'split.count': [2, integer(1, 2)],
      'split.no': [2, integer(0, 2)],
      'split.tensors.count': [5, integer(1)],
    } });
    const network = vi.spyOn(globalThis, 'fetch');
    const whole = vi.spyOn(model, 'arrayBuffer');
    const slices = vi.spyOn(model, 'slice');
    try {
      const result = await readLocalModel([model]);
      expect(result.facts.weights_bytes).toBe(model.size);
      expect(JSON.stringify(result.facts)).not.toContain(model.name);
      expect(network).not.toHaveBeenCalled();
      expect(whole).not.toHaveBeenCalled();
      expect(slices.mock.calls.length).toBeGreaterThan(1);
      for (const [start, end] of slices.mock.calls) {
        expect(Number(end) - Number(start)).toBeLessThanOrEqual(65536);
        expect(end).toBeLessThan(model.size);
      }
    } finally {
      network.mockRestore();
    }
  });

  it.each<[Parameters<typeof gguf>[0], RegExp]>([
    [{ version: 1 }, /version/], [{ version: 4 }, /version/], [{ magic: 'ABCD' }, /version/],
    [{ arch: 'deepseek2' }, /architecture/], [{ arch: 'qwen3next' }, /recurrent/],
    [{ count: 0 }, /invalid/], [{ count: 100000000 }, /invalid/], [{ duplicate: true }, /Duplicate/],
    [{ name: 'model-00001-of-00008.gguf' }, /Split/],
    [{ fields: { 'split.count': [2, integer(2, 2)] } }, /Split/],
    [{ fields: { 'split.tensors.count': uint(17) } }, /Split/],
    [{ fields: { 'general.type': string('adapter') } }, /architecture/],
    [{ fields: { 'qwen3moe.block_count': uint(0) } }, /layer count/],
    [{ fields: { 'qwen3moe.context_length': null } }, /context length/],
    [{ fields: { 'qwen3moe.context_length': [7, new Uint8Array([1])] } }, /context length/],
    [{ fields: { 'qwen3moe.attention.key_length': uint(256) } }, /key and value/],
    [{ fields: { 'qwen3moe.attention.value_length': null } }, /key and value/],
    [{ fields: { 'qwen3moe.attention.head_count_kv': strings('4', '8') } }, /KV head/],
    [{ fields: { 'qwen3moe.attention.head_count_kv': uint(3) } }, /dimensions/],
    [{ fields: { 'qwen3moe.attention.value_length_swa': uint(512) } }, /uniform/],
    [{ fields: { 'general.alignment': uint(3) } }, /invalid/],
    [{ fields: { 'tokenizer.ggml.tokens': [9, new Blob([integer(8), u64(2 ** 32)])] } }, /Too many/],
    [{ fields: { unknown: [9, new Blob([integer(9), u64(13)])] } }, /nested/],
    [{ fields: { unknown: [1234, ''] } }, /Unknown/],
    [{ tensorType: 4 }, /tensor type/], [{ offset: 1 }, /invalid/], [{ size: 1023 }, /invalid/],
    [{ size: 0 }, /invalid/],
  ])('refuses invalid GGUF input %#', async (options, reason) => {
    await expect(readLocalModel([gguf(options)])).rejects.toThrow(reason);
  });

  it('rejects a truncated header and multiple files', async () => {
    const f = gguf();
    await expect(readLocalModel([new File([f.slice(0, 64)], f.name)])).rejects.toThrow(/invalid/);
    await expect(readLocalModel([f, gguf({ name: 'other.gguf' })])).rejects.toThrow(/Select/);
  });

  it('rejects a forged length before reading the claimed body', async () => {
    const f = new File(['GGUF', integer(3), u64(1), u64(1), u64(2 ** 60), 'data'], 'bad.gguf');
    await expect(readLocalModel([f])).rejects.toThrow(/invalid/);
  });
});

function config(fields: Record<string, unknown> = {}) {
  return new File([JSON.stringify({
    model_type: 'llama', architectures: ['LlamaForCausalLM'], num_hidden_layers: 32, num_attention_heads: 32,
    hidden_size: 4096, max_position_embeddings: 131072, _name_or_path: 'provenance/only', ...fields,
  })], 'config.json');
}

function weights(name = 'model.safetensors', token = 'q', dataLength = 64) {
  const json = JSON.stringify({
    __metadata__: { format: 'pt' },
    [token]: { dtype: 'F32', shape: [16], data_offsets: [0, 64] },
  });
  return new File([u64(json.length), json, new Uint8Array(dataLength)], name);
}

const first = weights('model-00001-of-00002.safetensors', 'q');
const second = weights('model-00002-of-00002.safetensors', 'k');
const index = (weight_map: unknown = { q: first.name, k: second.name }) =>
  new File([JSON.stringify({ weight_map })], 'model.safetensors.index.json');

describe('local DeepSeek V4.1 profile suggestions', () => {
  const digests = {
    native: '8be45ce0476004a3f529fd896115a4a2e800a129ad2d3ec05b16050f52e21879',
    exl3: '1c078b3760f93676daf05b4b42335c1720bd4c15837bbe70dc9e8d3d5bbc9599',
  };
  const textConfig = {
    model_type: 'deepseek_v41_text', num_hidden_layers: 40, num_nextn_predict_layers: 3,
    num_attention_heads: 64, num_key_value_heads: 1, head_dim: 512,
    max_position_embeddings: 1048576, sliding_window: 128, index_topk: 512, q_lora_rank: 1280,
    compress_ratios: [0, 0, ...Array<number>(18).fill(2), ...Array<number>(20).fill(1), 0, 0, 0],
  };
  const native = { quant_method: 'fp8', expert_dtype: 'fp4' };
  const exl3 = { quant_method: 'exl3', bits: 3, routed_bpw: 2.779991, mtp_experts: 'source', mtp_experts_start_layer: 40 };
  const deepSeek = (extra: Record<string, unknown> = {}) => new File([JSON.stringify({
    model_type: 'deepseek_v41', architectures: ['DeepseekV41ForCausalLM'],
    text_config: textConfig, vision_config: { model_type: 'deepseek_v41_vision' },
    quantization_config: exl3, ...extra,
  })], 'config.json');

  function mockDigest(hex: string) {
    const bytes = Uint8Array.from(hex.match(/../g) ?? [], (s) => parseInt(s, 16));
    const digest = vi.fn().mockResolvedValue(bytes.buffer);
    vi.stubGlobal('crypto', { subtle: { digest } });
    return digest;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['exl3', 'native'] as const)('requires the exact %s config bytes and matching quantization', async (variant) => {
    const digest = mockDigest(digests[variant]);
    const file = deepSeek({ quantization_config: variant === 'native' ? native : exl3 });
    const read = vi.spyOn(file, 'arrayBuffer');
    expect(await inspectDeepSeek([file])).toBe(variant);
    expect(read).toHaveBeenCalledTimes(1);
    expect(digest).toHaveBeenCalledWith('SHA-256', await read.mock.results[0]?.value);
    expect(await inspectDeepSeek([deepSeek({ quantization_config: variant === 'native' ? exl3 : native })])).toBe('related');
  });

  it('reads only config.json and never calls the network, even with a multi-shard selection', async () => {
    mockDigest(digests.exl3);
    const network = vi.spyOn(globalThis, 'fetch');
    const others = [index(), first, second];
    const readers = others.flatMap((f) => [vi.spyOn(f, 'slice'), vi.spyOn(f, 'arrayBuffer'), vi.spyOn(f, 'text')]);
    const file = deepSeek({ _name_or_path: 'private/local-selection' });
    expect(await inspectDeepSeek([...others, file])).toBe('exl3');
    for (const reader of readers) expect(reader).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  });

  it('does not derive generic attention sizing from a related or confirmed config', async () => {
    mockDigest(digests.exl3);
    const files = [deepSeek(), weights()];
    expect(await inspectDeepSeek(files)).toBe('exl3');
    await expect(readLocalModel(files)).rejects.toThrow();
  });

  it('cannot confirm the release from the filename, repository name or layout alone', async () => {
    mockDigest('00'.repeat(32));
    const file = deepSeek({ _name_or_path: 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3' });
    expect(await inspectDeepSeek([file])).toBe('related');
    expect(await inspectDeepSeek([config({ _name_or_path: 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3' })])).toBeNull();
    expect(await inspectDeepSeek([new File([file], 'DeepSeek-V4.1-Flash-1214-EXL3.json')])).toBeNull();
  });

  it('recognizes the family without Web Crypto or if the digest fails', async () => {
    vi.stubGlobal('crypto', {});
    expect(await inspectDeepSeek([deepSeek()])).toBe('related');
    mockDigest(digests.exl3).mockRejectedValue(new Error('private exception details'));
    expect(await inspectDeepSeek([deepSeek()])).toBe('related');
  });

  it.each([
    { quantization_config: { ...exl3, routed_bpw: 2.7 } },
    { quantization_config: { ...exl3, bits: 4 } },
    { quantization_config: { quant_method: 'fp8' } },
    { text_config: { ...textConfig, compress_ratios: Array<number>(43).fill(1) } },
    { text_config: { ...textConfig, num_hidden_layers: 39 } },
    { text_config: { ...textConfig, num_nextn_predict_layers: 2 } },
    { text_config: { ...textConfig, num_key_value_heads: 8 } },
    { text_config: { ...textConfig, max_position_embeddings: '1048576' } },
  ])('does not attempt to confirm a different V4.1 layout or quantization %#', async (fields) => {
    const digest = mockDigest(digests.exl3);
    expect(await inspectDeepSeek([deepSeek(fields)])).toBe('related');
    expect(digest).not.toHaveBeenCalled();
  });

  it.each([
    { architectures: ['DeepseekV41ForCausalLM', 'Other'] }, { model_type: 'deepseek_v4' },
    { text_config: [] }, { text_config: { ...textConfig, model_type: 'llama' } },
    { vision_config: { model_type: 'other' } }, { auto_map: {} }, { peft_type: 'LORA' },
    { text_config: { ...textConfig, base_model_name_or_path: 'secret' } },
    { adapter_config: {} }, { extra: [{ lora_alpha: 16 }] }, { speculative_config: {} },
  ])('rejects conflicting architectures and untrusted model components %#', async (fields) => {
    const digest = mockDigest(digests.exl3);
    expect(await inspectDeepSeek([deepSeek(fields)])).toBeNull();
    expect(digest).not.toHaveBeenCalled();
  });

  it('rejects duplicate, mixed and auxiliary selections before reading any config', async () => {
    const file = deepSeek();
    const read = vi.spyOn(file, 'arrayBuffer');
    for (const extra of [deepSeek(), new File([file], 'CONFIG.JSON'), gguf(), weights('adapter_model.safetensors'),
      weights('.hidden.safetensors'), new File(['{}'], 'draft_config.json')]) {
      expect(await inspectDeepSeek([file, extra])).toBeNull();
    }
    expect(await inspectDeepSeek([])).toBeNull();
    expect(await inspectDeepSeek([file, first, first])).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it('bounds config size and suppresses malformed or unreadable file contents', async () => {
    const large = new File([new Uint8Array(2 ** 20 + 1)], 'config.json');
    const read = vi.spyOn(large, 'arrayBuffer');
    expect(await inspectDeepSeek([large])).toBeNull();
    expect(read).not.toHaveBeenCalled();
    for (const content of ['{secret', 'null', new Uint8Array([0xff])]) {
      expect(await inspectDeepSeek([new File([content], 'config.json')])).toBeNull();
    }
    const file = deepSeek();
    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('private path'));
    expect(await inspectDeepSeek([file])).toBeNull();
  });
});

describe('local safetensors', () => {
  it('reads only the selected config and safetensors header, and counts actual bytes', async () => {
    const model = weights();
    const slice = vi.spyOn(model, 'slice');
    const whole = vi.spyOn(model, 'arrayBuffer');
    expect(await readLocalModel([model, config()])).toEqual({
      label: 'model.safetensors',
      facts: {
        num_layers: 32, num_kv_heads: 32, head_dim: 128, head_dim_worked_out: true, max_context: 131072,
        repo: null, weights_upper_bound: false, weights_bytes: model.size,
      },
    });
    expect(whole).not.toHaveBeenCalled();
    expect(slice.mock.calls).toEqual([[0, 8], [8, model.size - 64]]);
  });

  it('uses all indexed shards once and explicit head_dim, with an unknown model context', async () => {
    const c = config({
      model_type: 'qwen3_moe', architectures: ['Qwen3MoeForCausalLM'], head_dim: 64,
      num_key_value_heads: 4, max_position_embeddings: undefined,
    });
    expect((await readLocalModel([index(), second, c, first])).facts).toMatchObject({
      weights_upper_bound: false, weights_bytes: first.size + second.size,
      num_kv_heads: 4, head_dim: 64, head_dim_worked_out: false, max_context: null,
    });
  });

  it('accepts a complete single shard family without an index as an upper bound', async () => {
    expect((await readLocalModel([second, config(), first])).facts).toMatchObject({
      weights_bytes: first.size + second.size, weights_upper_bound: true,
    });
  });

  it.each([0, 33])('checks the tensor directory for overlaps and holes at offset %d', async (offset) => {
    const header = JSON.stringify({
      q: { dtype: 'F32', shape: [8], data_offsets: [0, 32] },
      k: { dtype: 'F32', shape: [8], data_offsets: [offset, 64] },
    });
    const f = new File([u64(header.length), header, new Uint8Array(64)], 'model.safetensors');
    await expect(readLocalModel([config(), f])).rejects.toThrow(/invalid/);
  });

  it.each<[Record<string, unknown>, RegExp]>([
    [{ model_type: 'unknown' }, /architecture/], [{ architectures: ['Other'] }, /architecture/],
    [{ model_type: 'qwen3', architectures: ['Qwen3ForCausalLM'] }, /head_dim/],
    [{ auto_map: { AutoConfig: 'x' } }, /Custom/], [{ draft_vocab_size: 8 }, /draft/],
    [{ vision_config: {} }, /multiple/], [{ nested: [{ repo: 'name/project' }] }, /references/],
    [{ num_attention_heads: true }, /head count/], [{ num_key_value_heads: 0 }, /head count/],
    [{ num_hidden_layers: '32' }, /layer count/], [{ hidden_size: 4097 }, /head size/],
    [{ head_dim: -1 }, /head size/], [{ max_position_embeddings: 1.25 }, /context/],
    [{ num_hidden_layers: 2, sizes: [128, 256] }, /Per-layer/], [{ heads: { '0': 64 } }, /Per-layer/],
  ])('rejects ambiguous or malformed config %#', async (patch, reason) => {
    await expect(readLocalModel([config(patch), weights()])).rejects.toThrow(reason);
  });

  it.each<[File[], RegExp]>([
    [[], /Select/], [[config()], /Select/], [[first, second], /Select/],
    [[config(), first], /Select/], [[config(), second, index()], /missing/],
    [[config(), first, second, weights(), index()], /extra/],
    [[config(), first, second, index({ q: second.name, k: first.name })], /unindexed/],
    [[config(), first, second, index({ q: first.name, k: second.name, v: second.name })], /Missing indexed/],
    [[config(), first, second, index([])], /weight map/],
    [[config(), first, weights(second.name, 'q')], /Duplicate/],
    [[config(), first, weights('model.safetensors-00002-of-00002.safetensors', 'k')], /Select/],
    [[config(), weights(), weights()], /duplicate/], [[config(), weights(), config()], /duplicate/],
    [[config(), weights(), weights('draft.safetensors')], /draft/],
    [[config(), weights('model.safetensors', 'model.layers.0.attn.q_proj.lora_A.weight')], /uniform/],
    [[config(), weights(), weights('.hidden.safetensors')], /hidden/],
    [[config(), weights(), new File(['{}'], 'adapter_config.json')], /adapter/],
    [[config(), weights(), new File(['abc'], 'other.bin')], /Select/],
    [[config(), weights('model.safetensors', 'q', 63)], /invalid/],
    [[config(), new File([u64(65536), '{}'], 'model.safetensors')], /invalid/],
    [[new File(['not json'], 'config.json'), weights()], /Could not read/],
    [[new File([new Uint8Array(1024 ** 2 + 1)], 'config.json'), weights()], /too large/],
  ])('rejects incomplete or ambiguous files %#', async (files, reason) => {
    await expect(readLocalModel(files)).rejects.toThrow(reason);
  });
});

// Qwen3.5 and Qwen3-Coder-Next use three linear layers followed by one full attention layer.
type Variant = 'dense' | 'moe' | 'next';
const mask = (variant: Variant) => Array.from({ length: { dense: 24, moe: 40, next: 48 }[variant] }, (_, i) => (i + 1) % 4 !== 0);
const recurrentArray = (values: number[]): Field => [9, new Blob([integer(7), u64(values.length), new Uint8Array(values)])];

function hybridGguf(variant: Variant, patch: Record<string, Field | null> = {}, extra: string[] = []) {
  const arch = { dense: 'qwen35', moe: 'qwen35moe', next: 'qwen3next' }[variant];
  const moe = variant !== 'dense';
  const metadata: Record<string, Field | null> = {
    block_count: uint(mask(variant).length), embedding_length: uint(moe ? 2048 : 1024),
    'attention.head_count': uint(moe ? 16 : 8), 'attention.head_count_kv': uint(2),
    'attention.key_length': uint(256), 'attention.value_length': uint(256),
    'ssm.conv_kernel': uint(4), 'ssm.group_count': uint(16), 'ssm.state_size': uint(128),
    'ssm.time_step_rank': uint(moe ? 32 : 16), 'ssm.inner_size': uint(moe ? 4096 : 2048),
    full_attention_interval: uint(4),
    ...patch,
  };
  return gguf({
    arch, fields: Object.fromEntries(Object.entries(metadata).map(([name, value]) => [`${arch}.${name}`, value])),
    tensors: [
      ...mask(variant).map((linear, i) => `blk.${i}.${linear ? 'ssm_conv1d' : 'attn_k_norm'}.weight`),
      ...extra,
    ],
  });
}

function hybridConfig(variant: Variant, text: Record<string, unknown> = {}, outer: Record<string, unknown> = {}) {
  const moe = variant !== 'dense';
  const common = {
    num_hidden_layers: mask(variant).length, full_attention_interval: 4, hidden_size: moe ? 2048 : 1024,
    head_dim: 256, num_key_value_heads: 2, num_attention_heads: moe ? 16 : 8, max_position_embeddings: 262144,
    linear_conv_kernel_dim: 4, linear_key_head_dim: 128, linear_value_head_dim: 128, linear_num_key_heads: 16,
    linear_num_value_heads: moe ? 32 : 16,
  };
  if (variant === 'next') {
    return new File([JSON.stringify({
      model_type: 'qwen3_next', architectures: ['Qwen3NextForCausalLM'], ...common, ...text, ...outer,
    })], 'config.json');
  }
  const type = moe ? 'qwen3_5_moe' : 'qwen3_5';
  return new File([JSON.stringify({
    model_type: type, architectures: [moe ? 'Qwen3_5MoeForConditionalGeneration' : 'Qwen3_5ForConditionalGeneration'],
    vision_config: { model_type: type, depth: 12 },
    text_config: {
      model_type: `${type}_text`, ...common, layer_types: mask(variant).map((linear) => linear ? 'linear_attention' : 'full_attention'),
      mtp_num_hidden_layers: 1, mtp_use_dedicated_embeddings: false,
      mamba_ssm_dtype: 'float32', ...text,
    },
    ...outer,
  })], 'config.json');
}

function hybridWeights(variant: Variant, extra = variant === 'next' ? [] : ['mtp.fc.weight', 'mtp.layers.0.self_attn.k_proj.weight']) {
  const root = variant === 'next' ? 'model' : 'model.language_model';
  const keys = mask(variant).map((linear, i) =>
    `${root}.layers.${i}.${linear ? 'linear_attn.conv1d' : 'self_attn.k_proj'}.weight`);
  const names = [...keys, ...extra];
  if (variant !== 'next') names.push('model.visual.patch_embed.proj.weight');
  const header = JSON.stringify(Object.fromEntries(names.map((key, i) =>
    [key, { dtype: 'F32', shape: [1], data_offsets: [i * 4, i * 4 + 4] }])));
  return new File([u64(header.length), header, new Uint8Array(4 * names.length)], 'model.safetensors');
}

describe('Qwen3.5 and Qwen3-Coder-Next text cache', () => {
  it.each<[Variant, number, number, number]>([
    ['dense', 24, 6, 20201472], ['moe', 40, 10, 65863680], ['next', 48, 12, 79036416],
  ])('separates full-attention KV from fixed float32 state for %s GGUF and safetensors', async (variant, layers, full, bytes) => {
    const gg = hybridGguf(variant);
    const hf = hybridWeights(variant);
    for (const files of [[gg], [hf, hybridConfig(variant)]]) {
      expect((await readLocalModel(files)).facts).toEqual({
        num_layers: layers, num_kv_heads: 2, head_dim: 256, head_dim_worked_out: false, max_context: 262144,
        weights_bytes: files[0]?.size, weights_upper_bound: false, repo: null,
        hybrid: { attention_layers: full, state_bytes_per_stream: bytes },
      });
    }
  });

  it('reads explicit GGUF recurrent flags and full_attention_interval as independent layout sources', async () => {
    const gg = hybridGguf('next', { full_attention_interval: null, 'attention.recurrent_layers': recurrentArray(mask('next').map(Number)) });
    const hf = hybridConfig('next');
    const a = await readLocalModel([gg]);
    const b = await readLocalModel([hf, hybridWeights('next')]);
    expect(a.facts.hybrid).toEqual(b.facts.hybrid);
  });

  it.each<Record<string, Field | null>>([
    { full_attention_interval: null }, { full_attention_interval: uint(0) }, { full_attention_interval: uint(3) },
    { 'attention.recurrent_layers': recurrentArray([1, 0]) },
    { 'attention.recurrent_layers': recurrentArray(mask('dense').map(() => 2)) },
    { 'attention.recurrent_layers': recurrentArray(mask('dense').map((x) => Number(!x))) },
    { 'attention.recurrent_layers': strings('linear_attention') },
    { 'ssm.state_size': null }, { 'ssm.time_step_rank': uint(4) }, { 'ssm.group_count': uint(13) },
    { 'ssm.conv_kernel': uint(2 ** 30) }, { 'ssm.inner_size': uint(4096) }, { nextn_predict_layers: uint(1) },
    { 'attention.head_count_kv': null }, { 'attention.key_length': null, 'attention.value_length': null },
  ])('rejects ambiguous or malformed hybrid GGUF metadata %#', async (patch) => {
    await expect(readLocalModel([hybridGguf('dense', patch)])).rejects.toThrow();
  });

  it('refuses hybrid GGUF with a draft or conflicting tensor layout', async () => {
    for (const name of ['d2t', 'blk.24.nextn.eh_proj.weight', 'blk.2.attn_k_norm.weight']) {
      await expect(readLocalModel([hybridGguf('dense', {}, [name])])).rejects.toThrow();
    }
  });

  it.each<Record<string, unknown>>([
    { model_type: 'other' }, { num_hidden_layers: 25 }, { head_dim: undefined }, { num_key_value_heads: null },
    { linear_num_value_heads: 17 }, { linear_key_head_dim: 256 }, { linear_conv_kernel_dim: false },
    { layer_types: ['linear_attention'] }, { layer_types: undefined, full_attention_interval: undefined },
    { layer_types: mask('dense').map(() => 'other') }, { full_attention_interval: 8 },
    { mtp_num_hidden_layers: 2 }, { mtp_num_hidden_layers: 0 }, { mtp_use_dedicated_embeddings: true },
    { draft_vocab_size: 12 }, { mamba_ssm_dtype: 'float64' },
  ])('rejects unverified or inconsistent text configs %#', async (patch) => {
    await expect(readLocalModel([hybridConfig('dense', patch), hybridWeights('dense')])).rejects.toThrow();
  });

  it('requires the expected conditional generation model, text weights and at most one bundled MTP head', async () => {
    const c = hybridConfig('dense');
    await expect(readLocalModel([c, weights('model.safetensors', 'mtp.fc.weight')])).rejects.toThrow();
    await expect(readLocalModel([c, hybridWeights('dense', ['mtp.layers.1.self_attn.k_proj.weight'])])).rejects.toThrow();
    for (const patch of [{ architectures: ['DFlashDraftModel'] }, { num_hidden_layers: 10 }, { vision_config: { model_type: 'other' } }]) {
      await expect(readLocalModel([hybridConfig('dense', {}, patch), hybridWeights('dense')])).rejects.toThrow();
    }
  });

  it.each([{ full_attention_interval: undefined }, { full_attention_interval: 8 }, { mtp_num_hidden_layers: 1 },
    { architectures: ['Qwen3ForCausalLM'] }, { text_config: {} }])('requires an unambiguous Coder-Next text stack %#', async (patch) => {
    await expect(readLocalModel([hybridConfig('next', patch), hybridWeights('next')])).rejects.toThrow();
  });
});
