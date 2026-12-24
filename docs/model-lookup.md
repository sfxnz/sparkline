# Model lookup and manual estimates

Use **Will it fit?** to size a fresh model load. For a fixed workload, choose **Repo or model details**,
set the stream count and context length, then press **Estimate**. For a recommendation across your
cluster, use the [coding agent planner](coding-agents.md). Both use the memory available while other
processes are still running. If the model is already loaded, check its serving limits and test that endpoint.

## Public repositories

Enter a public Hugging Face ID such as `Qwen/Qwen3-8B` and press **Look up**. Choose the repo for the
exact quantization you plan to load. Two versions with the same parameter count can have different
file sizes. Check the source labels beside **Weights** and **KV cache** in the result.

The console reads the repo's file list, `config.json` and, when needed, `model.safetensors.index.json`.
It uses file sizes for the weights and dimensions from the config for the cache. It never downloads
the weight payloads or executes model code during lookup.

| Lookup result | What to check |
|---|---|
| Size and shape | Check whether your server also loads an adapter, a base or draft model, or files from another folder or repo. Account for these separately. |
| Shape only | Sparkline recognized the language model but could not establish the weight total. Enter the size of the files your engine will load. |
| Neither | Read the reason shown. For a supported layout, enter both size and shape. Otherwise use **Engine limits** for the exact launch. |

A completed lookup replaces both sets of model details, clears the old result and keeps your workload.
Quick fill can supply the running server's context if you have not chosen one. Invalid IDs, a disabled
lookup or a browser that cannot reach the console leave the previous model details in place.

### What counts toward the weight size

- For an indexed model, the console counts each file in the index's `weight_map` once. Every named
  file must exist, and every safetensors file in the repo must be accounted for, including subfolders.
  Without an index, the only safetensors file must be a top-level `model.safetensors`.
- If the index exceeds 1 MiB, Sparkline can show an **upper bound** on file size when every safetensors
  file belongs to one top-level shard family such as `model-00001-of-00026.safetensors`. It totals the
  listed shards. This cannot confirm that the download is complete or bound the server's memory use.
- Duplicate file listings, extra safetensors files and ambiguous additional weights can prevent a size
  estimate. The lookup skips recognized alternate formats and training state. For example, a GGUF copy
  beside safetensors contributes no bytes to the public lookup. Open the GGUF locally to size that copy.
- A top-level `adapter_config.json`, draft-target keys such as `num_target_layers`, or a config string
  naming another repo can indicate that the answering model lives elsewhere. Sparkline then leaves
  both size and shape blank. It ignores provenance in `_name_or_path` and code references under
  `auto_map` when checking for other repos.

### Recognizing the language model

The public lookup matches `model_type` and the first entry in `architectures`. The
[recognized pairs](../server/sparkline/console/fit.py) include Llama, Mistral, Mixtral, Qwen2,
Qwen3, Gemma 2, Granite and Phi. For uniform attention it reads the top-level fields in the
[manual estimate](#manual-estimate) table. A missing or null KV head count normally defaults to
the attention head count. The result flags a head size derived by division. Qwen3 and Gemma 2
require an explicit `head_dim`.

Unrecognized pairs, ambiguous per-layer widths, unsupported nested layouts and certain custom model
or config classes prevent automatic sizing. For instance, the lookup checks for different numeric
values or objects per layer, skipping vocabulary IDs. Matching field names alone cannot tell how often
each layer runs or what state it stores.

**Qwen3.5 and Qwen3-Next** have a separate text-generation estimate. Sparkline checks the nested
`text_config` for Qwen3.5 dense and MoE models and the top-level config for Qwen3-Next, including
Qwen3-Coder-Next. It checks the full-attention interval, layer order where declared and linear-state
dimensions. Only full-attention layers add KV per token. Each linear layer adds a fixed float32
convolution history and recurrent matrix per stream. The file total includes bundled vision and
prediction heads. Use engine limits for image inputs, speculative decoding or extra cache checkpoints.

## Local files

Choose **Open local files** to feed the coding agent planner. Select files for one model and one
quantization on the computer running the browser.

- **GGUF** accepts one complete little-endian v2 or v3 file with supported tensor types. Recognized
  architectures are `llama`, `qwen2`, `qwen2moe`, `qwen3`, `qwen3moe`, `qwen35`, `qwen35moe` and
  `qwen3next`. The reader checks the metadata and tensor directory against the file size. Split
  GGUFs, unequal key and value widths and metadata over 16 MiB are unsupported.
- **Safetensors** needs `config.json`, all shards and their index when available. Without an index,
  select `model.safetensors` or one complete numbered family. An unindexed multi-file total is marked
  as an upper bound. The browser checks tensor names, data ranges, shard membership and, for supported
  hybrid models, the layer layout. Limits are 1,024 selected files, 1 MiB for the config, 8 MiB for
  the index and 16 MiB across shard headers.
- For **DeepSeek V4.1 Flash 1214**, the reader can suggest a profile from `config.json` alone. An exact
  match requires a recognized config digest and browser support for Web Crypto. Related configs may
  share dimensions. Confirm the weights and launch settings before using the EXL3 reference.

The [local reader](../web/src/views/fit/localModel.ts) checks metadata and file boundaries. It cannot
verify every weight value, identify omitted auxiliary files, or predict how an engine transforms or
offloads weights.

## Manual estimate

For a model with uniform attention, fill in **Model details and single-GPU estimate**. For a multimodal
model, use the dimensions of the text decoder and include all loaded weights.

| Field | Value |
|---|---|
| Weights | Total size of the weight files loaded together. Exclude duplicate copies and unused formats. Use GiB (2³⁰ bytes) or GB (10⁹ bytes). |
| Layers | `num_hidden_layers` |
| KV heads | `num_key_value_heads`, or `num_attention_heads` for ungrouped attention |
| Head size | `head_dim`, or `hidden_size / num_attention_heads` when the model uses that exact division |
| KV cache dtype | The engine's cache precision. FP16 and BF16 use two bytes per element. FP8 uses one where supported. |
| Context length | Tokens per stream including the prompt and reply. Enter an exact count or use `K` for 1,024 tokens. The 128K and 256K presets use 131,072 and 262,144 tokens. |
| Concurrent streams | 1–32 simultaneous requests sharing one copy of the weights |

Editing dimensions switches the estimate to uniform attention and clears the model's inferred context
limit. Changing only the weight size keeps the recognized shape. Press **Estimate** again after editing.

For each stream, KV bytes equal `2 × attention layers × KV heads × head size × bytes per element × context tokens`.
The factor of two accounts for keys and values. Sparkline adds the weights once, KV and any recurrent
state for every stream, then 10–20% for runtime overhead. For example, 32 attention layers, eight KV
heads, head size 128 and BF16 use 128 KiB per token. Two 128K streams need 32 GiB of KV. With 20 GiB
of weights the estimated total is 57.2–62.4 GiB.

Each online unified-memory node contributes its available system memory less a 4 GiB reserve. On a
node with dedicated GPUs, the estimate uses the GPU reporting the most free VRAM. **Fits** means
the high end of the range fits, **Tight** means only the low end fits, and **Does not fit** means
even the low end exceeds the budget. **Unknown** means the node or memory reading is unavailable.

On GB10, vLLM can exceed `--gpu-memory-utilization` during startup. Treat **Tight** as a likely
failure. Check the model and engine context limits separately. Sliding windows, shared latent caches
and linear layers can reduce the actual cache, while wider or repeated layers can increase it.
Offloading, AMD GTT limits and macOS wired-memory limits require separate checks.

## Privacy and offline use

**Look up**, Enter in the repo field, **Quick fill** and links containing `/fit?repo=…` can all
initiate a public lookup. Only use public IDs. The console accepts `owner/name` with up to 96 ASCII
characters per part, starting with a letter or digit, followed by letters, digits, dots, dashes or
underscores. Consecutive dots are rejected. The built-in DeepSeek 1214 choices are handled locally.

The console uses HTTPS GET requests to `huggingface.co` without authorization headers or cookies.
It follows up to three redirects per resource on that exact HTTPS origin and rejects user information
in redirect URLs. The response limit is 1 MiB per resource. The public service sees the console host's
address and the requested ID.

Local files and their names stay in the browser. The planner sends the model's dimensions, byte
counts, workload and selected settings to your console. Selecting a built-in profile sends its
reference ID. Set `hf_lookup = false` in [console.toml](../README.md#consoletoml) to disable public
lookups. The `recipes` setting separately controls the console's recipe requests.
