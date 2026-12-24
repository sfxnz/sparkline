import { EXL3 } from './deepseekSource';
import { readEngineReport } from './engineReport';

const read = (lines: string, name = 'boot.log') => readEngineReport(new File([lines], name));

const vPool = 'GPU KV cache size: 372,877 tokens';
const vCap = 'Maximum concurrency for 327,680 tokens per request: 1.14x';
const vBoth = vPool + ', ' + vCap;
const vInit = 'Initializing a V1 LLM engine (v0.30.0) with config: max_seq_len=327680, tensor_parallel_size=2, pipeline_parallel_size=1, data_parallel_size=1';
const vArgs = "non-default args: {'nnodes': 2, 'tensor_parallel_size': 2, 'max_num_seqs': 2, 'block_size': 2304}";
const v = [vArgs, vInit, vBoth].join('\n');

describe('local vLLM startup metadata', () => {
  it('uses engine-reported equivalent KV tokens once, ignoring rounding and the draft model', async () => {
    const file = [
      '\ufeff\x1b[0;36m(APIServer pid=1)\x1b[0m INFO 09-28 08:16:22 [api_utils.py:273] ' + vArgs,
      'INFO [model.py:123] Using max model len 16384',
      '(EngineCore pid=175) INFO 09-28 08:16:36 [core.py:122] ' + vInit,
      '(EngineCore pid=175) INFO 09-28 08:29:21 [kv_cache_utils.py:2204] ' + vBoth,
    ].join('\r\n');
    expect(await read(file, 'BOOT.LOG')).toStrictEqual({
      engine: 'vLLM', ranks: 2, context: 327680, sequences: 2, pool: 372877, partitions: 1, block: 1, wholeWindows: true,
    });
  });

  it('accepts separate lines, without inventing a sequence count or rank count from the ratio', async () => {
    expect(await read(vPool + '\n' + vCap.replace('1.14x', '500.00x'))).toStrictEqual({
      engine: 'vLLM', context: 327680, pool: 372877, partitions: 1, block: 1, wholeWindows: true,
    });
  });

  it('accepts the V1 launch context when no ratio was reported', async () => {
    expect(await read(vInit + '\n' + vPool)).toMatchObject({ context: 327680, pool: 372877, ranks: 2, wholeWindows: true });
  });

  it.each(['{}', "{'max_model_len': -1}", "{'max_model_len': 327680}"])('handles automatic or corroborating launch options %#', async (settings) => {
    const file = 'non-default args: ' + settings + '\n[vLLM] ' + vPool + '\nvLLM: ' + vCap;
    expect(await read(file)).toMatchObject({ context: 327680, pool: 372877 });
  });

  it('reads only top-level args and uses the smaller of two explicit scheduling limits', async () => {
    const file = [
      'non-default args: {"speculative_config": {"max_num_seqs": 1, "tensor_parallel_size": 4}, "max_num_seqs": 8, "max_num_active_seqs": 6}',
      "Initializing a V1 LLM engine with config: model='label, max_seq_len=12, \\'example\\'', speculative_config=SpeculativeConfig(model='abc', max_seq_len=128, tensor_parallel_size=9), max_seq_len=327680, tensor_parallel_size=1",
      vBoth,
    ].join('\n');
    expect(await read(file)).toMatchObject({ sequences: 6, context: 327680, ranks: 1 });
  });

  it('accepts active sequences without a configured maximum', async () => {
    expect(await read("non-default args: {'max_num_active_seqs': 8}\n" + vBoth)).toMatchObject({ sequences: 8 });
  });

  it.each([
    vPool, vCap, vArgs, vInit, 'Using max model len 327680\n' + vPool, vPool + '\nUsing max model len 16384',
    vBoth.replace('372,877', '0'), vBoth.replace('372,877', '37,28'), vBoth.replace('372,877', 'bad'),
    vBoth.replace('372,877', '9007199254740993'), vBoth.replace('372,877', String(2 ** 40 + 1)),
    vBoth.replace('327,680', '16777217'), vBoth.replace('327,680', '131.072'), vBoth.replace('327,680', '128K'),
    'GPU KV cache size: 524288 bytes\n' + vCap, vBoth.replace('1.14x', 'unknown'),
    v + '\n' + vPool, v + '\n' + vCap, v + '\n' + vArgs, v + '\n' + vInit, v + '\n' + v,
    v + '\nGPU KV cache size 123', v + '\nllama_context: constructing llama_context',
    v.replace('max_seq_len=327680', 'max_seq_len=123'),
    v.replace('tensor_parallel_size=2', 'tensor_parallel_size=1'),
    v.replace("'max_num_seqs': 2", "'max_num_seqs': 2, 'max_num_seqs': 2"),
    v.replace("'max_num_seqs': 2", "'max_num_seqs': -1"),
    v.replace("'max_num_seqs': 2", "'max_num_seqs': 2.5"),
    v.replace("'max_num_seqs': 2", "'max_num_seqs': 65537"),
    v.replace("'block_size': 2304", "'block_size': 0"),
    "non-default args: {'max_model_len': 2621\n" + vBoth,
    "non-default args: {'max_model_len': 262144}\n" + vBoth,
    "non-default args: {'max_model_len': 327680}\n" + vPool,
    "non-default args: {'max_model_len': 327680, 'block_size': }\n" + vBoth,
    "non-default args: {'max_num_seqs': 4, 'draft': [1,2)}\n" + vBoth,
    "non-default args: {'model': 'unclosed}\n" + vBoth,
  ])('rejects incomplete, malformed or ambiguous limits %#', async (file) => {
    await expect(read(file)).rejects.toThrow();
  });

  it.each([
    "'tensor_parallel_size': 3", "'pipeline_parallel_size': 4", "'data_parallel_size': 2",
    "'decode_context_parallel_size': 2", "'prefill_context_parallel_size': 2", "'nnodes': 4",
    "'nnodes': 2, 'tensor_parallel_size': 1",
  ])('does not assume an unsupported topology %#', async (arg) => {
    await expect(read('non-default args: {' + arg + '}\n' + vBoth)).rejects.toThrow(/unsupported/);
  });

  it.each(['tensor_parallel_size', 'pipeline_parallel_size', 'data_parallel_size'])('checks %s in the init config too', async (key) => {
    await expect(read('Initializing a V1 LLM engine with config: ' + key + '=4\n' + vBoth)).rejects.toThrow(/unsupported/);
  });
});

describe('packed DeepSeek 1214 startup evidence', () => {
  const alias = 'deepseek-ai/DeepSeek-V4.1-Flash-1214';
  const weights = '/private-sentinel/models--' + EXL3.replace('/', '--') + '/snapshots/main';
  const draft = "{'method': 'dspark', 'num_speculative_tokens': 5, 'draft_sample_method': 'greedy'}";
  const args = [
    "'model': '" + weights + "'", "'model_tag': '" + weights + "'", "'served_model_name': ['" + alias + "']",
    "'max_model_len': 500000", "'quantization': 'exl3'", "'nnodes': 2", "'tensor_parallel_size': 2",
    "'block_size': 64", "'kv_cache_memory_bytes': 6442450944", "'kv_cache_dtype': 'fp8'",
    "'max_num_batched_tokens': 4096", "'max_num_seqs': 16", "'speculative_config': " + draft,
  ];
  const launch = 'non-default args: {' + args.join(', ') + '}';
  const init = "Initializing a V1 LLM engine with config: model='" + weights + "', " +
    "speculative_config=SpeculativeConfig(method='dspark', model='" + weights + "', num_spec_tokens=5), " +
    'max_seq_len=500000, tensor_parallel_size=2, quantization=exl3, kv_cache_dtype=fp8, served_model_name=' + alias;
  const capacity = 'GPU KV cache size: 2,777,314 tokens, Maximum concurrency for 500,000 tokens per request: 5.55x';
  const generic = {
    engine: 'vLLM', context: 500000, pool: 2777314, sequences: 16, ranks: 2, wholeWindows: true, partitions: 1, block: 1,
  };
  const log = (options: string, config = '') => [options, config, capacity].join('\n');

  it.each([
    [4096, 4, 1851529], [4096, 5, 2314421], [4096, 6, 2777314], [8192, 6, 2278965],
  ])('keeps the whole-window fallback with prefill %i and %i GiB cache', async (prefill, gib, pool) => {
    const cacheBytes = gib * 2 ** 30;
    const file = log(launch, init).replace('4096', String(prefill)).replace('6442450944', String(cacheBytes))
      .replace('2,777,314', String(pool)).replace('5.55x', (pool / 500000).toFixed(2) + 'x');
    const report = await read(file);
    expect(report).toStrictEqual({ ...generic, pool, packed1214: { prefill, cacheBytes } });
    expect(JSON.stringify(report)).not.toContain('private-sentinel');
  });

  it('recognizes complete launch arguments with a direct EXL3 identifier and no init line', async () => {
    const direct = launch.replaceAll(weights, 'sfxnz/DeepSeek-V4.1-Flash-1214-EXL3');
    expect(await read(log(direct))).toStrictEqual({ ...generic, packed1214: { prefill: 4096, cacheBytes: 6442450944 } });
  });

  it.each([
    'model', 'served_model_name', 'tensor_parallel_size', 'max_num_seqs', 'max_model_len', 'kv_cache_dtype',
    'quantization', 'max_num_batched_tokens', 'kv_cache_memory_bytes', 'speculative_config',
  ])('keeps the generic import without %s', async (name) => {
    const partial = args.filter((arg) => !arg.startsWith("'" + name + "'"));
    const file = log('non-default args: {' + partial.join(', ') + '}');
    expect(await read(file)).not.toHaveProperty('packed1214');
  });

  it.each([
    launch.replace(alias, alias + '-test'), launch.replace(alias, 'other/' + alias),
    launch.replace(alias, alias + "', 'another"), launch.replace(alias, alias.replace('1214', '1017')),
    launch.replace(weights, weights + '/unrelated'), launch.replace(weights, weights.replace('1214', '1017')),
    launch.replaceAll(weights, 'wrong-owner/DeepSeek-V4.1-Flash-1214-EXL3'),
    launch.replaceAll(weights, '/private-sentinel/not-DeepSeek-V4.1-Flash-1214-EXL3'),
    launch.replaceAll(weights, '/private-sentinel/DeepSeek-V4.1-Flash-1214-EXL3-backup'),
    launch.replace("'model_tag': '" + weights + "'", "'model_tag': 'other'"),
    launch.replace("'nnodes': 2", "'nnodes': 1"), launch.replace("'block_size': 64", "'block_size': 128"),
    launch.replace("'nnodes': 2, 'tensor_parallel_size': 2", "'tensor_parallel_size': 1"),
    launch.replace("'max_num_seqs': 16", "'max_num_seqs': 8"),
    launch.replace("'max_num_seqs': 16", "'max_num_seqs': 16, 'max_num_active_seqs': 4"),
    launch.replace('500000', "500000, 'max_model_len': None"),
    launch.replace('500000', "500000, 'max_seq_len': 65536"),
    launch.replace('500000', '-1'), launch.replace('4096', '2048'), launch.replace('4096', "'4096'"),
    launch.replace('6442450944', '6442450945'), launch.replace('6442450944', 'None'),
    launch.replace("'fp8'", "'fp8_e5m2'"), launch.replace("'exl3'", "'exl3-alt'"),
    launch.replace("'dspark'", "'dspark2'"), launch.replace("'greedy'", "'probabilistic'"),
    launch.replace("tokens': 5", "tokens': 50"), launch.replace("tokens': 5", "tokens': '5'"),
    launch.replace("tokens': 5", "tokens': 5, 'num_speculative_tokens': 5"),
    launch.replace(draft, "{'method': 'dspark', 'other': {'num_speculative_tokens': 5}}"),
    launch.replace(draft, '{"method":"dspark", "num_speculative_tokens":5, "dynamic":true}'),
    launch.replace(draft, "'method=dspark, num_speculative_tokens=5'"), launch.replace(draft, '{not-a-pair}'),
    launch.replace('4096', "4096, 'max_num_batched_tokens': 4096"),
    launch.replace('6442450944', "6442450944, 'kv_cache_memory_bytes': 5368709120"),
    launch.replace("'kv_cache_dtype': 'fp8'", "'other': {'kv_cache_dtype': 'fp8'}"),
    launch.replace("'served_model_name':", "'api_key':"),
  ])('ignores look-alikes, unsupported and ambiguous launch options %#', async (options) => {
    const result = await read(log(options));
    expect(result).toMatchObject({ engine: 'vLLM', wholeWindows: true, pool: 2777314 });
    expect(result).not.toHaveProperty('packed1214');
  });

  it.each([
    init.replace(alias, 'other'), init.replace(weights, 'other'), init.replace('exl3', 'native'),
    init.replace('fp8', 'bf16'), init.replace("method='dspark'", "method='eagle'"),
    init.replace('num_spec_tokens=5', 'num_spec_tokens=4'), init.replace("model='" + weights + "', num_spec", "model='wrong', num_spec"),
    init + ', kv_cache_memory_bytes=4294967296', init + ', max_num_batched_tokens=8192', init + ', max_model_len=65536',
  ])('downgrades inconsistent profile evidence in a V1 init line %#', async (other) => {
    expect(await read(log(launch, other))).toStrictEqual(generic);
  });

  it('leaves unrelated vLLM reports unchanged for malformed optional values', async () => {
    const file = "non-default args: {'speculative_config': {bad}, 'kv_cache_memory_bytes': 'secret', " +
      "'max_num_batched_tokens': [], 'kv_cache_dtype': None}\n" + vBoth;
    expect(await read(file)).toStrictEqual(await read(vBoth));
  });
});

const llama = [
  'llama_context: n_seq_max             = 4',
  'llama_context: n_ctx                 = 1048576',
  'llama_context: n_ctx_per_seq         = 262144',
].join('\n');
const slots = "0.00.162.394 I srv    load_model: initializing, n_slots = 4, n_ctx_slot = 131072, kv_unified = 'false'";

describe('local llama.cpp startup metadata', () => {
  it('keeps context in fixed slots and ignores training and request traces', async () => {
    const file = [
      'print_info: n_ctx_train = 4194304',
      llama,
      'llama_context: n_ctx_per_seq (262144) < n_ctx_train (4194304) -- warning',
      'slot load_model: id 0 | task -1 | new slot, n_ctx = 16',
    ].join('\n');
    expect(await read(file)).toStrictEqual({
      engine: 'llama.cpp', context: 262144, sequences: 4, pool: 1048576, partitions: 4, block: 1, wholeWindows: false,
    });
  });

  it('honors newer n_ctx_seq and a lower slot cap', async () => {
    const file = llama.replace('n_ctx_per_seq', 'n_ctx_seq').replaceAll('llama_context:', '0.00.141.528 I llama_context:');
    expect(await read(file + '\n' + slots)).toMatchObject({ context: 131072, sequences: 4, pool: 524288 });
  });

  it('bounds shared context by the aggregate allocation, rounding down to equal slots', async () => {
    const file = llama.replace('262144', '1048576').replaceAll('1048576', '1048579');
    expect(await read(file)).toMatchObject({ context: 262144, sequences: 4, pool: 1048576, partitions: 4 });
  });

  it.each([
    llama.replace('262144', '0'), llama.replace('262144', '1048577'), llama.replace('1048576', 'no'),
    llama.replace('= 4', '= 0'), llama.replace('= 4', '= 65537'), llama.replace('= 4', '= -1'),
    llama.replace('1048576', String(2 ** 40 + 1)), llama.replace('n_ctx_per_seq', 'n_ctx_train'),
    llama + '\n' + llama, llama + '\nllama_context: n_ctx_seq = 262144',
    llama + '\n' + slots.replace('n_slots = 4', 'n_slots = 6'), llama + '\n' + slots.replace('131072', '524288'),
    llama + '\n' + slots + '\n' + slots, llama + '\n' + slots + ', n_ctx_slot = 1', llama + '\n' + vBoth,
  ])('rejects incomplete, malformed or conflicting slot reports %#', async (file) => {
    await expect(read(file)).rejects.toThrow();
  });
});

const tfSelection = 'info: glm kv selection: pool pages; TF_KV_PAGES=on (env); rank 0 of 2; cache fp8';
const tfAlloc = "[tensorfold] CUDA sm_121 device 0: model 83.38 GiB; 4 streams at once, the engine's own and 3 more taking 5984 pages of 512 rows (10.11 GiB) as they need them (enough for 5 at a 524288-token window), 16 kept states' slots";
const tfServe = '[tensorfold] serving private-model at http://localhost (sampling: temperature 1.0, top_p 0.95; drafts: off; context: 524288; loaded in 37.9s)';
const tf = [tfSelection, tfAlloc, tfServe].join('\n');

describe('local TensorFold startup metadata', () => {
  it('counts the GLM pages once and leaves an unreported partition count unset', async () => {
    expect(await read(tf, 'run.txt')).toStrictEqual({
      engine: 'TensorFold', context: 524288, sequences: 4, ranks: 2, pool: 3063808, block: 512, wholeWindows: false,
    });
  });

  it('recognizes an explicit two-rank launch and KV sharding selection', async () => {
    const report = ['== TensorFold 1.2.10, TP=2: head + worker', 'TF_GLM_KV_SHARD=1', tfAlloc, tfServe].join('\n');
    expect(await read(report)).toMatchObject({ ranks: 2, partitions: 2, sequences: 4, pool: 3063808 });
    expect(await read('TF_GLM_KV_SHARD=0\n' + tf)).toMatchObject({ partitions: 1 });
  });

  it('uses an explicit rank count from repeated P2P diagnostics without counting them as additional allocations', async () => {
    const diagnostics = ['info: p2p: rank 0 of 2: startup', 'info: p2p: rank 0 of 2: GPU 0'];
    expect(await read([...diagnostics, tfAlloc, tfServe].join('\n'))).toMatchObject({ ranks: 2, pool: 3063808 });
    await expect(read([...diagnostics, 'info: p2p: rank 0 of 1', tfAlloc, tfServe].join('\n'))).rejects.toThrow(/conflicting/);
    await expect(read(['info: rank 0 of 4', tfAlloc, tfServe].join('\n'))).rejects.toThrow(/unsupported/);
  });

  it('also supports fixed-window GLM launches', async () => {
    const file = [
      tfSelection.replace('pool pages', 'window per stream'),
      '[tensorfold] CUDA device 0: model 86 GiB; 4 streams at once, 3.61 GiB each at a 524288-token window (fp8 caches), a 4.5 GiB prompt cache',
      tfServe,
    ].join('\n');
    expect(await read(file)).toStrictEqual({
      engine: 'TensorFold', ranks: 2, sequences: 4, context: 524288, pool: 2097152, partitions: 4, block: 1, wholeWindows: false,
    });
  });

  it('never derives a KV pool or lane count from DeepSeek prompt slots', async () => {
    const file = [
      'rank0 [tensorfold] CUDA rank 0 startup estimate 82.56 GiB within 98.59 GiB; native 1048576, allocated prompt/reply window 1048576, cache slots 1048582',
      'rank0 [tensorfold] rank 0 of 2: 40 layers, 76.07 GiB of weights in 25.8 s',
      'rank0 [tensorfold] serving example at http://localhost on CUDA, rank 0 of 2 (sampling: top_p 1.0; drafts: on; prompts: bf16 activations; context: 1048576; loaded in 43.5s)',
      'rank1 [tensorfold] rank 1 of 2: 40 layers, 76.07 GiB of weights in 25.9 s',
    ].join('\n');
    expect(await read(file)).toStrictEqual({ engine: 'TensorFold', ranks: 2, context: 1048576, wholeWindows: false });
  });

  it.each([
    tfAlloc, tf.replace('5984', '-1'), tf.replace('5984', '0'), tf.replace('5984', String(2 ** 40)),
    tf.replace('512 rows', '65537 rows'), tf.replace('4 streams', '65537 streams'), tf.replace('4 streams', '0 streams'),
    tf.replace('context: 524288', 'context: 524289'), tf.replace('context: 524288', 'context: 524K'),
    tf.replace('rank 0 of 2', 'rank 0 of 3'), tf.replace('rank 0 of 2', 'rank 2 of 2'),
    tf.replace('pool pages', 'window per stream'), 'TensorFold 1.2.4, TP=4\n' + tf,
    tf.replace('pool pages', 'unknown'), 'TensorFold 1.2.4, TP=2, TP=4\n' + tf, 'TensorFold 1.2.4, TP=2, DP=2\n' + tf,
    tf.replace('taking 5984', 'taking 32 pages of 512 rows, taking 5984'),
    tf.replace('context: 524288', 'context: 131072;    context: 524288'),
    tf.replace('4 streams at once', '2 streams at once, 4 streams at once'),
    'TensorFold 1.2.4, TP=1\n' + tf, 'TF_GLM_KV_SHARD=1\n' + tf.replace('0 of 2', '0 of 1'),
    tf + '\n' + tfServe, tf + '\n' + tfAlloc, tf + '\n' + vBoth, tf + '\n' + llama,
  ])('rejects malformed or conflicting limits %#', async (file) => {
    await expect(read(file)).rejects.toThrow();
  });
});

describe('startup log file handling', () => {
  it('does not execute log text, issue network calls, or expose any text besides the engine identifier', async () => {
    const sensitive = 'private-sentinel';
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      const raw = "non-default args: {'model': '/home/" + sensitive + "/model', 'api_key': '" + sensitive + "', 'custom': 'fetch()'}";
      const report = await read(raw + '\n' + vBoth, sensitive + '.txt');
      expect(Object.values(report).filter((v) => typeof v === 'string')).toEqual(['vLLM']);
      await expect(read(raw + '\n' + vBoth.replace('372,877', sensitive), sensitive + '.log')).rejects.not.toThrow(sensitive);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('reads bounded chunks across UTF-8 and CRLF boundaries', async () => {
    const file = new File(['x'.repeat(65535), 'é\r\n', vPool, '\r\n', vCap], 'boot.txt');
    const slices = vi.spyOn(file, 'slice');
    const whole = vi.spyOn(file, 'arrayBuffer');
    expect((await readEngineReport(file)).context).toBe(327680);
    expect(whole).not.toHaveBeenCalled();
    expect(slices.mock.calls.length).toBeGreaterThan(1);
    for (const [start, end] of slices.mock.calls) expect(Number(end) - Number(start)).toBeLessThanOrEqual(65536);
  });

  it('rejects oversized input before reading it', async () => {
    const file = new File(['a'], 'boot.log');
    Object.defineProperty(file, 'size', { value: 16 * 1024 ** 2 + 1 });
    const slices = vi.spyOn(file, 'slice');
    await expect(readEngineReport(file)).rejects.toThrow(/16 MiB/);
    expect(slices).not.toHaveBeenCalled();
  });

  it('replaces unexpected I/O errors with a fixed message', async () => {
    const file = new File(['a'], 'private-sentinel.log');
    vi.spyOn(file, 'slice').mockImplementation(() => { throw Error('private-sentinel'); });
    await expect(readEngineReport(file)).rejects.toThrow(/^Could not read the startup report\. Select one UTF-8 text file\.$/);
  });

  it.each([
    new File([''], 'boot.log'), new File([v], 'boot.json'), new File([v], 'boot.log.exe'),
    new File([v, '\n\x00binary'], 'boot.log'), new File([new Uint8Array([0xff]), v], 'boot.txt'),
    new File(['\x0c', v], 'boot.log'), new File([v, '\x1b[1;'], 'boot.txt'),
    new File(['x'.repeat(256 * 1024 + 1), '\n', v], 'boot.log'), new File(['unknown'], 'boot.txt'),
  ])('rejects non-text, malformed, and unsupported input %#', async (file) => {
    await expect(readEngineReport(file)).rejects.toThrow();
  });
});
