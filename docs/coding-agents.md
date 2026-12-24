# Plan context and concurrency for coding agents

Start in **Will it fit?** for a fresh load. If the model is already running, go to **Test coding
agents** on the server or recipe. A live server has already paid for its weights and cache.
Charging them again against the remaining memory can wrongly rule out a useful configuration.

The default goal is **up to eight agents**, each with **at least 128K** and ideally **256K**.
Each window includes the reply. At 256K, the default 8K reserve leaves **248K** for the system
prompt, code, tools, history and chat template. Here 1K means 1,024 tokens. A model that serves
exactly 128,000 tokens falls short of 128K.

## Try the workflow without hardware

1. Open the [demo](../README.md#try-it-in-one-minute-no-spark-needed). In **Recipes**, choose
   **Plan agents** on **Demo Duo 90B EXL3**.
2. Compare the simulated alternatives. Four agents get 256K, six get 192K and eight get 144K.
   The default balance gives six agents 184K for input plus 8K for each reply.
3. Start the demo recipe. Select **Test coding agents** on the running recipe. Check the proposed
   windows, counts and total input, then confirm the simulated load.
4. In **Best tested balance**, adjust first-token latency or decode speed. Sparkline rechecks
   the saved measurements immediately. A faster setting may favor a different point.

![A simulated coding agent plan](screenshots/coding-agents-light.png)

## Identify the model and engine

| Source | What Sparkline uses |
|---|---|
| **Repo or model details** | A public safetensors repo for the exact quantization, or the weights and model dimensions you enter. Confirm the serving limit if it is missing. |
| **Open local files** | One supported GGUF or `config.json` with the safetensors shards and index. For DeepSeek 1214, even a config alone can suggest the relevant reference. |
| **Serving recipe** | The complete deployment's [capacity profile](serve-manifest.md#optional-capacity-profile), including runtime, cache, node count and a minimum free memory requirement. |
| **Engine limits** | An exact launch's measured bytes per rank and usable cache. Read a saved vLLM, llama.cpp or TensorFold startup log or enter limits manually. |
| **DeepSeek 1214 · vLLM** | A text-only estimate for the specific EXL3 deployment on two Sparks described below. |

Local files and logs stay in your browser. The planner sends numeric facts or a named built-in
configuration to your console. Public repo lookup is optional. The [model lookup guide](model-lookup.md)
explains file coverage, hybrid layouts, trust limits and the distinction between disk and resident size.

For a new deployment using **Engine limits**, measure the busiest rank during startup **and**
long prefill and decode. Count all weights, drafts, runtime, scratch and the whole allocated KV cache.
The startup KV total alone cannot tell you this cost. A report with several boots or incomplete
limits may need a clean single-boot log or manual values. Opening a different report clears the
previous reservation.

- **Token blocks** applies to a divisible pool. Enter usable tokens once for the serving instance.
  Set one partition for a shared pool, or one per independent fixed slot. Requests stay inside one
  partition, and allocations round to whole blocks. A llama.cpp per-slot limit can be much smaller
  than its total context.
- **Full windows** applies when the engine reports an equivalent token count at its configured
  request limit. Changing that limit or switching accounting modes clears the count. Enter the value
  for the new configuration. Some cache groups cost the same for shorter requests. Sparkline allows only as many
  complete windows as fit, subject to the scheduler limit. The confirmed 1214 layout below provides
  a more specific calculation.

## Read a fresh-load recommendation

The console refreshes the estimate every ten seconds while the page is visible and connected. Use
**Refresh memory** immediately before a load. The planner checks each online node's current sample,
excludes stale or unusable readings and leaves 4 GiB free on unified-memory systems. Dedicated GPU
estimates use the single device with the most free VRAM. Other processes keep their allocations.
Fresh-load plans skip nodes reserved by a managed recipe or benchmark, including during startup and
recovery. If two node names report the same GPU UUID, the planner counts that device once.
Without a UUID it cannot detect duplicates, so list each physical machine only once.

- **One model copy** uses one GPU. For supported ordinary models, Sparkline counts weights once,
  per-request KV and any modeled recurrent state, then adds 20% for runtime. Constrained windows
  round down to 8K steps while preserving an affordable exact minimum.
- **Independent copies** must each fit a complete model. The allocation shows how many agents
  to route to each copy. Leftover bytes on different devices cannot form an extra stream.
- **Two-node split** requires GB10 Sparks with a matching active RDMA rail and reciprocal peer IDs.
  Both ranks serve the same requests. The smaller rank budget limits the pair. The general estimate
  assumes evenly split weights and KV heads, replicates a lone KV head and rejects other odd splits.
  Check engine and model support separately. A link alone cannot establish that the launch will work.

For each agent count, Sparkline finds the longest affordable window up to the target. It discards
options below the minimum and minimizes the sum of squared fractional gaps to the two goals.
For six agents at 192K, both gaps to eight at 256K are 25%. Four at 256K miss the agent goal by 50%.
The first score is 0.125 and the second 0.25, so six at 192K wins. Ties favor longer context, then
more agents, fewer nodes, a simpler placement and more memory left on the tightest rank.

Open **Memory on …** to see exclusions and shortfalls. If the model limit is unknown, confirm it
before relying on a recommendation. Selecting a chart row changes the proposed test. Planning
neither reserves memory nor starts a model.

## DeepSeek V4.1 Flash 1214 with vLLM

The preset targets the [2.78 bpw EXL3 conversion](https://huggingface.co/sfxnz/DeepSeek-V4.1-Flash-1214-EXL3)
and [two-Spark e23 recipe](https://github.com/sfxnz/DeepSeek-V4.1-Flash-1214-EXL3-2.78bpw-vLLM-2x-DGX-Spark).
The [original model](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214) uses different weights.
The recipe can serve the original model ID while loading EXL3. An alias or config file alone cannot
prove which weights or cache are active. Select the conversion explicitly if suggested.

The preset assumes text only, TP2, Engram tables on NVMe, packed FP8 cache groups, fixed five-token
DSpark drafts, two in-flight batches and a 500,000-token request ceiling. It compares 16 scheduler
slots to allow testing up to eight agents. Choose **4 · Public recipe limit** for the four-slot
scheduler. No setting in this page modifies the recipe.

| KV per Spark | Batch tokens | Free memory per Spark | Equivalent tokens at 500,000 | Projected balance with 16 slots |
|---|---:|---:|---:|---:|
| 6 GiB | 8,192 | 120 GiB | 2,278,965 | 7 × 220K |
| 6 GiB | 4,096 | 119.5 GiB | 2,777,314 | 8 × 256K |
| 5 GiB | 4,096 | 118.5 GiB | 2,314,421 | 7 × 256K |
| 4 GiB | 4,096 | 117.5 GiB | 1,851,529 | 6 × 247K |

The last column projects memory capacity with the default goals. With four slots every row tops out
at four agents. **Compare all four configurations** considers the rows that fit the current pair.
Under memory pressure the table still shows what a quieter pair might allow. The planner withholds
the recommendation if no selected configuration fits.

![Simulated two-Spark pair with the 6 GiB cache and 8,192-token prefill selected](screenshots/deepseek-1214-light.png)

**How the estimates were calibrated.** The reference uses saved two-Spark text launches. The largest
observed non-KV host draw in the calibration set was about 109.25 GiB at a 4,096-token prefill batch.
The estimate rounds up to 109.5 GiB on each rank, adds the KV allocation, allows an extra 0.5 GiB
for the larger batch and keeps 4 GiB for the OS. A 64K prefill consumed more memory than the
startup monitor showed. Available-memory snapshots include background activity and can miss peaks.
The allowance is the same with fewer scheduler slots. Recheck both ranks, swap and preemptions
under load. Vision, extra graphs and different builds can change these numbers.

**How the cache is counted.** The [page calculation](../server/sparkline/console/deepseek.py) gives
each rank its own pool of 46,080-byte pages and leaves a null page unused. Each request uses
43 sliding groups, three groups growing in 128-token blocks, one growing in 64-token blocks and
three compressor rings. The sliding cost covers a 128-token window, up to two prefill chunks
and alignment. The planner budgets 17 extra speculative positions, caps the result at the
launch limit and rounds constrained windows down to 1K steps. Dividing 2,278,965 by a smaller
window would miss the fixed cost. At an 8,192-token batch, six agents can each fit 256K,
seven fit 220K and eight fit 158K.

**What to verify.** Review the reference settings alongside your launch. The 4,096-token batch
profiles assume `DSV41_PREFILL_EMPTY_CACHE_TOKENS=0`. Keep the graph set small and verify the
scheduler, drafts and cache on both nodes. Higher concurrency can fall back to eager execution.
Saved four-request results cannot establish the speed or reliability of eight cold coding sessions.
A smaller batch can increase capacity while increasing the wait for the first token.

## Check the running server

1. Use **Review test after launch** for the chosen point, **Compare full plan** for the original
   goals, or **Test coding agents** on a running server. Select the served model and client node.
   A loopback address is relative to that agent. The 1214 gateway and its vLLM upstream share one
   cache. Choose a single endpoint.
2. Use a detected limit, the pinned recipe or **Use startup limits for this endpoint**. A live pool
   reported at the configured limit uses whole windows. To try the 1214 packed projection, read a
   complete head startup log. The layout, quantization, model ID, TP, slots, batch, drafts and cache
   count must agree with the reference and any live readings. Explicitly confirm the remaining
   settings. Editing them, switching endpoints or losing the connection clears the confirmation.
   When you arrive from a four-slot plan, the test respects that ceiling even before importing a log.
3. Review the stream counts, reply sample, total input and request count. A ramp tests one, two,
   four and the selected maximum where applicable. **Planned count only** sends one wave at each
   chosen window. Comparing windows tests up to four sizes. For 1214 it prioritizes windows where
   the next agent would require less context. Large comparisons can take hours. Avoid other traffic.
4. Confirm the load separately. Keep this tab open for later runs. Stopping requests cancellation.
   Leaving the page or losing the connection prevents later starts. Check **History** for an
   already submitted run before trying again.
5. In **Best tested balance**, adjust the maximum p95 first-token time and minimum p10 decode
   rate. Defaults are 120 seconds and 15 tokens/s. The ranking uses only complete, measured levels
   with zero failures, enough context, bounded prompt usage and timed decode samples. All requested
   streams must overlap between their first and last text arrivals for a multi-agent level to win.

The coding test supports targets through 256K on upgraded agents. Synthetic inputs have distinct
prefixes and leave up to 2K of tokenization margin in addition to the reply reserve. The default
sample requests up to 128 output tokens. Longer samples through 4,096 tokens are capped by the
reserve. Check the reported input range. A short reply cannot demonstrate that a full 8K output
would complete for every stream. Peak overlap measures a shared instant of decoding. Before relying
on a plan, repeat it with representative tools, long outputs and real tasks. Check coding quality
separately from serving speed.
