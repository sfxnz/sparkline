# `sparkline.toml` reference

A recipe repository becomes servable from the Sparkline console when it has a `sparkline.toml` at its root.
The file declares the container that serves the model. Sparkline builds every `docker` command from it and
runs no script from the repository. For public DGX Spark serving recipes and examples, see the companion
catalog at [github.com/sfxnz/spark-recipes](https://github.com/sfxnz/spark-recipes).

The console reads the file from the head commit of the default branch. Each node then fetches the head of
the default branch for itself. It refuses a head that is not that commit, and a `sparkline.toml` that is not
byte for byte the file the console read. Do not mark the file `export-subst` in `.gitattributes`: GitHub then
rewrites it in the archive, and every node refuses it.

## A one-node example

```toml
schema = 1
name = "Example 30B NVFP4"
nodes = 1
port = 8000
min_available_gib = 60

[image]
ref = "vllm/vllm-openai@sha256:0a51ea5b4ae2dc5d81890e5173f54203d2a3ae0cfffe51b8fd2afd4391bfd967"

[[model]]
repo = "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-NVFP4"
revision = "b14872a58afd94e2fbbc1e5a1fe4ebb7dfdc5fdd"

[container]
env = { HF_HUB_OFFLINE = "1" }
args = ["{model.0}", "--revision", "{revision.0}", "--host", "0.0.0.0", "--port", "{port}"]
```

## Rules for the whole file

- The file is TOML, at most 64 KiB.
- The repository archive at the commit is at most 200 MiB, packed and unpacked, and holds at most 20,000
  files. A node refuses a larger one.
- An unknown key is an error. So is a value of the wrong type.
- A recipe with an invalid file is listed in the console as not servable, with the key and the reason.

## Top-level keys

| Key | Type | Required | Meaning |
|---|---|---|---|
| `schema` | integer | yes | Must be `1`. |
| `name` | string | no | The name shown in the console. The default is the repository name. |
| `nodes` | integer | yes | `1` or `2`. The number of DGX Sparks the recipe needs. |
| `port` | integer | yes | The port where the API answers on the head node. 1024 to 65535. |
| `ready_path` | string | no | The path that answers 200 when the model is loaded. The default is `/v1/models`. |
| `min_available_gib` | integer | yes | The memory, in GiB of `MemAvailable`, that each node needs before the start. |
| `disk_gib` | integer | no | The free disk, in GiB, that a first start needs for the image and the weights. The console warns when a node has less. |
| `start_timeout_min` | integer | no | How long the head may take to answer on `ready_path`. 1 to 180. The default is 30. |
| `head_delay_s` | integer | no | Two nodes only. The wait between the worker container start and the head container start. 0 to 600. The default is 0. |

## `[image]`

Set exactly one of `ref` and `[[image.build]]`.

| Key | Type | Meaning |
|---|---|---|
| `ref` | string | An image to pull. It must end in `@sha256:` and 64 hex digits. `docker buildx imagetools inspect <image>` prints the digest. |

### `[[image.build]]`

Each table is one `docker build`, run on every node in the order written. The last `tag` is the image that
serves. A later Dockerfile can use an earlier tag in its `FROM` line.

| Key | Type | Required | Meaning |
|---|---|---|---|
| `dockerfile` | string | yes | The path of the Dockerfile inside the repository. |
| `context` | string | no | The path of the build context inside the repository. The default is `.`. |
| `tag` | string | yes | The local image tag, such as `my-recipe:1.0`. Lowercase, with no `/` (so no registry or path) and no digest. |
| `args` | table | no | Build arguments, as `NAME = "value"`. |

A node refuses a build when an image with the same tag already exists and a different recipe, or a person,
made that image.

## `[[model]]`

Each table is one Hugging Face repository. Every node downloads it into its own Hugging Face cache before
the container starts. A recipe whose image holds the weights has no `[[model]]` table.

| Key | Type | Required | Meaning |
|---|---|---|---|
| `repo` | string | yes | The repository id, `org/name`. |
| `revision` | string | yes | The full commit hash, 40 hex digits. A branch or a tag is an error. |
| `include` | array of strings | no | File patterns to download. The default is the whole repository. |

The download runs `hf download` inside the serving image. Set `container.download_image` when the serving
image has no `hf` command.

## Optional `[capacity]` profile

Use this table to let **Will it fit?** plan agent concurrency from the engine's actual cache allocation.
It is particularly useful with offloaded weights, a compressed cache or fixed request slots. Upgrade the
console and every participating agent to 0.6.0 or later first. Older versions reject this table as an
unknown key. Existing recipes can omit it.

Measure the complete recipe with the pinned models, including any draft model, the same image, flags and
rank count. Use a conservative cache size that stays available for requests. Update these values when
changing the serving configuration. The planner uses this profile for the whole recipe at that commit.
The table supplies no container arguments and leaves the agent's launch commands unchanged.

For example, this fictional two-node recipe needs `nodes = 2` and `min_available_gib = 100` or more at the
top of the file. Each rank needs 96 GiB plus 4 GiB of OS headroom.

```toml
[capacity]
ranks = 2
bytes_per_rank = 103079215104
context_tokens = 262144
max_sequences = 8
pool_tokens = 1179648
partitions = 1
block_tokens = 16
```

The seven numeric fields are positive integers. `partitions` and `block_tokens` default to 1.
The optional `whole_windows` flag is a boolean.

| Key | Meaning |
|---|---|
| `ranks` | One rank per Spark. Must equal `nodes`. |
| `bytes_per_rank` | Peak resident bytes on the most demanding rank, including weights, runtime, scratch and the entire allocated cache. Exclude the OS reserve. |
| `context_tokens` | Per-request limit including prompt and reply, up to 16,777,216. Use the configured serving window. |
| `max_sequences` | Concurrent sequence limit per instance, up to 65,536. |
| `pool_tokens` | Total usable KV tokens for one serving instance across all ranks. Count a sharded pool once. |
| `partitions` | Number of equally sized independent cache pools. Each request must fit inside one pool. For fixed slots, set this to the slot count. |
| `block_tokens` | Cache allocation granularity. Each partition must contain at least one complete block. |
| `whole_windows` | Defaults to `false`. Use `true` for an equivalent token count reported at the configured window. Keep `partitions` and `block_tokens` at 1. |

With `whole_windows = true`, a shared `pool_tokens = 2278965` at `context_tokens = 500000` allows four
requests, even if each request is shorter. Some compressed caches include a fixed cost per request.
Dividing the equivalent total by a shorter prompt can overstate capacity. See the
[coding agent guide](coding-agents.md) for the DeepSeek 1214 reference launch and shorter-window estimates.

Set `min_available_gib` to at least the per-rank bytes rounded up to GiB plus the 4 GiB reserve. Preflight
checks this threshold on **each** node. In this example the shared pool holds six full 192K contexts or
eight 144K contexts. Eight 256K requests would exceed it. The planner estimates capacity before loading.
Run a benchmark on the serving endpoint to check latency and decode rate.

## `[container]`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `args` | array of strings | empty | The arguments after the image name. |
| `env` | table | empty | Environment variables, as `NAME = "value"`. |
| `entrypoint` | string | the image's | Replaces the image entrypoint. |
| `head_args`, `worker_args` | array of strings | empty | Appended to `args` on rank 0, or on every other rank. |
| `head_env`, `worker_env` | table | empty | Added to `env` on rank 0, or on every other rank. The rank value wins for a name in both. |
| `shm_gib` | integer | not set | The `--shm-size`, in GiB. |
| `infiniband` | boolean | `true` when `nodes = 2` | Gives the container `/dev/infiniband`, the `IPC_LOCK` capability and unlimited locked memory. |
| `hf_cache` | string | `/root/.cache/huggingface` | Where the node's Hugging Face cache is mounted in the container. |
| `hf_cache_ro` | boolean | `false` | Mounts the Hugging Face cache read-only. |
| `cache` | string | not set | Where a directory kept for this recipe on the node is mounted. Use it for compiled kernels. |
| `files` | array of tables | empty | Files or directories from the repository, mounted read-only. Each table has `src` (a path inside the repository) and `dst` (an absolute container path). |
| `download_image` | string | the serving image | A digest-pinned image with the `hf` command, used only for the downloads. |

A path inside the repository is relative and has no `..` segment, backslash, or colon. A container path is
absolute and has no `..` segment or colon.

## Placeholders

Sparkline replaces these inside `args`, `head_args`, `worker_args`, and the values of `env`, `head_env`, and
`worker_env`. Text in braces that does not have this form, such as a JSON argument, passes through unchanged.
A name that is not in this table is an error.

| Placeholder | Value |
|---|---|
| `{port}` | The `port` key. |
| `{rank}` | The rank of this node. The head is 0. |
| `{nodes}` | The `nodes` key. |
| `{head_ip}` | The interconnect IPv4 address of the head. Two nodes only. |
| `{node_ip}` | The interconnect IPv4 address of this node. Two nodes only. |
| `{iface}` | The interconnect network interface of this node. Two nodes only. |
| `{hca}` | The RDMA device of that interface. Two nodes only. |
| `{model.N}` | The `repo` of the `[[model]]` table at position N, counted from 0. |
| `{revision.N}` | The `revision` of that model. |
| `{snapshot.N}` | The container path of that model's snapshot directory in the Hugging Face cache. |
| `{hf_cache}` | The `container.hf_cache` path. |
| `{cache}` | The `container.cache` path. An error when `container.cache` is not set. |

## What Sparkline adds to every serving container

A manifest cannot change these flags or add others.

```
docker run -d --restart no --init --log-opt max-size=100m --log-opt max-file=3
           --gpus all --network host --ipc host
```

- The container uses the host network, so the server binds the address its own arguments name.
- The mounts are the Hugging Face cache, the recipe's cache directory, and the `files` entries. A manifest
  cannot name a path on the host.
- A node with `hf_token` in its `agent.toml` passes the token to the container as `HF_TOKEN`.
- Sparkline labels the container, and Stop removes the containers with that label.

## What a manifest cannot express

- A script that runs on the host, before or after the start.
- A watchdog process on the host.
- Values computed from the node at start time, such as a cache size taken from the free memory. Write a
  fixed value.
- A second serving container on the same node.

## Two nodes

With `nodes = 2`, the console starts rank 1 first, waits for its container, waits `head_delay_s`, and then
starts rank 0. Both nodes build or pull the image and download the weights for themselves. The nodes need a
direct interconnect with an IPv4 address and an RDMA device on each side. Sparkline reads those from the
nodes and fills the placeholders. It does not configure the link.
