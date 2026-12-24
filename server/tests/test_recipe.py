"""A recipe's sparkline.toml and the docker commands planned from it: what parses, what is refused and why,
the exact argv per rank, and that no manifest reaches a docker option outside the fixed container shape."""

from __future__ import annotations

import posixpath

import pytest
from pydantic import ValidationError

from sparkline.common.recipe import (
    BuildImage,
    Download,
    HostPaths,
    Labels,
    ManifestError,
    PlanError,
    Pull,
    Ready,
    Run,
    parse_manifest,
    plan,
)
from sparkline.common.schema import NodeFacts, ServeStart

REV, REV_2, COMMIT = "a" * 40, "b" * 40, "c" * 40
IMAGE = f"vllm/vllm-openai@sha256:{'0' * 64}"
HF_IMAGE = f"registry.example/tools/hf-cli:1.4@sha256:{'1' * 64}"
HEAD_IP, WORKER_IP = "203.0.113.1", "203.0.113.2"

PATHS = HostPaths(hf_cache="/srv/hf", cache="/srv/sparkline/cache/r", checkout="/srv/sparkline/checkout/r")
LABELS = Labels(serve_id="s1", node_id="spark1", owner="example-org", repo="Model-vLLM", sha=COMMIT)
SOLO = NodeFacts(rank=0, nodes=1)
HEAD = NodeFacts(rank=0, nodes=2, head_ip=HEAD_IP, node_ip=HEAD_IP, iface="enp1s0f0np0", hca="rocep1s0f0")
WORKER = NodeFacts(rank=1, nodes=2, head_ip=HEAD_IP, node_ip=WORKER_IP, iface="enp1s0f1np1", hca="rocep1s0f1")

ONE_NODE = f"""
schema = 1
name = "Qwen3 8B"
nodes = 1
port = 8000
ready_path = "/health"
min_available_gib = 60
disk_gib = 25

[image]
ref = "{IMAGE}"

[[model]]
repo = "Qwen/Qwen3-8B"
revision = "{REV}"

[container]
args = ["{{model.0}}", "--host", "0.0.0.0", "--port", "{{port}}", "--revision", "{{revision.0}}"]
env = {{ CUTE_DSL_ARCH = "sm_121a" }}
"""

TWO_NODES = f"""
schema = 1
nodes = 2
port = 8000
min_available_gib = 100
start_timeout_min = 45
head_delay_s = 20

[[image.build]]
dockerfile = "docker/Dockerfile.base"
context = "docker"
tag = "tf-base:1.2.5"
args = {{ TF_REF = "v1.2.5", JOBS = "8" }}

[[image.build]]
dockerfile = "Dockerfile"
tag = "tf-serve:1.2.5"

[[model]]
repo = "nvidia/Model-A"
revision = "{REV}"
include = ["*.safetensors", "*.json"]

[[model]]
repo = "Qwen/Model-B"
revision = "{REV_2}"

[container]
entrypoint = "/opt/serve"
args = ["--model", "{{snapshot.0}}", "--draft", "{{model.1}}@{{revision.1}}", "--world", "{{nodes}}",
        "--rank", "{{rank}}", "--kv", "{{cache}}/kv", "--hub", "{{hf_cache}}"]
head_args = ["--listen", "{{head_ip}}:{{port}}"]
worker_args = ["--join", "{{head_ip}}", "--bind", "{{node_ip}}", "--iface", "{{iface}}", "--hca", "{{hca}}"]
env = {{ MODE = "cluster", ROLE = "any" }}
head_env = {{ ROLE = "head" }}
worker_env = {{ ROLE = "worker", NODE = "{{node_ip}}" }}
shm_gib = 16
hf_cache = "/models"
hf_cache_ro = true
cache = "/cache"
files = [{{ src = "templates/chat.jinja", dst = "/chat.jinja" }}]
download_image = "{HF_IMAGE}"
"""

RUN_SHAPE = ["--restart", "no", "--init", "--log-opt", "max-size=100m", "--log-opt", "max-file=3"]
RUN_SHAPE += ["--gpus", "all", "--network", "host", "--ipc", "host"]
INFINIBAND = ["--device", "/dev/infiniband", "--cap-add", "IPC_LOCK", "--ulimit", "memlock=-1:-1"]


def parse(text: str):
    return parse_manifest(text.encode())


def refusal(text: str):
    with pytest.raises(ManifestError) as e:
        parse(text)
    return e.value.problem


CAPACITY = """
[capacity]
ranks = 2
bytes_per_rank = 103079215104
context_tokens = 262144
max_sequences = 8
pool_tokens = 1179648
"""


def test_a_serving_profile_covers_the_complete_recipe_without_changing_its_commands():
    plain = parse(TWO_NODES)
    profiled = parse(TWO_NODES + CAPACITY)
    assert plain.capacity is None
    assert [m.repo for m in profiled.models] == ["nvidia/Model-A", "Qwen/Model-B"]
    assert profiled.capacity.model_dump() == {
        "ranks": 2,
        "bytes_per_rank": 96 * 2**30,
        "context_tokens": 262144,
        "max_sequences": 8,
        "pool_tokens": 1179648,
        "partitions": 1,
        "block_tokens": 1,
        "whole_windows": False,
    }
    for rank in (HEAD, WORKER):
        for token in (True, False):
            assert plan(profiled, rank, PATHS, LABELS, token) == plan(plain, rank, PATHS, LABELS, token)


@pytest.mark.parametrize(
    ("profile", "key", "detail"),
    [
        (CAPACITY.replace("ranks = 2", "ranks = 1"), "capacity", "nodes"),
        (CAPACITY.replace("103079215104", "103079215105"), "capacity", "101"),
        (CAPACITY.replace("103079215104", "0"), "capacity.bytes_per_rank", "greater than 0"),
        (CAPACITY.replace("103079215104", str(2**53)), "capacity.bytes_per_rank", "less than"),
        (CAPACITY.replace("262144", '"262144"'), "capacity.context_tokens", "integer"),
        (CAPACITY.replace("262144", str(2**24 + 1)), "capacity.context_tokens", "less than"),
        (CAPACITY.replace("max_sequences = 8", "max_sequences = true"), "capacity.max_sequences", "integer"),
        (CAPACITY.replace("max_sequences = 8", "max_sequences = 0"), "capacity.max_sequences", "greater"),
        (CAPACITY.replace("pool_tokens = 1179648", ""), "capacity.pool_tokens", "missing"),
        (CAPACITY.replace("1179648", "-1"), "capacity.pool_tokens", "greater"),
        (CAPACITY + "partitions = 0", "capacity.partitions", "greater"),
        (CAPACITY + "block_tokens = 0", "capacity.block_tokens", "greater"),
        (CAPACITY + "whole_windows = 1", "capacity.whole_windows", "boolean"),
        (CAPACITY + "whole_windows = true\npartitions = 2", "capacity", "whole_windows"),
        (CAPACITY + "block_tokens = 4096\npartitions = 289", "capacity", "block"),
        (CAPACITY + 'args = ["--privileged"]', "capacity.args", "block_tokens"),
    ],
)
def test_invalid_recipe_capacity_is_refused(profile, key, detail):
    problem = refusal(TWO_NODES + profile)
    assert f"`{key}`" in problem.message
    assert detail in problem.message or detail in problem.fix


def test_a_single_node_recipe_pulls_downloads_runs_and_waits_for_the_api():
    m = parse(ONE_NODE)
    assert (m.name, m.nodes, m.port, m.min_available_gib, m.disk_gib) == ("Qwen3 8B", 1, 8000, 60, 25)
    assert plan(m, SOLO, PATHS, LABELS, hf_token=False) == [
        Pull(ref=IMAGE, argv=["docker", "pull", IMAGE]),
        Download(
            repo="Qwen/Qwen3-8B",
            revision=REV,
            argv=[
                *["docker", "run", "--rm", "--name", "sparkline-serve-s1-dl"],
                *["--label", "sparkline.serve=s1", "--label", "sparkline.node=spark1"],
                *["--label", "sparkline.serve.recipe=", "--label", "sparkline.serve.rank="],
                *["--label", "sparkline.serve.port="],
                *["--network", "host", "-e", "HF_HOME=/hf", "-v", "/srv/hf:/hf", "--entrypoint", "hf"],
                *[IMAGE, "download", "Qwen/Qwen3-8B", "--revision", REV],
            ],
        ),
        Run(
            name="sparkline-serve-s1-r0",
            argv=[
                *["docker", "run", "-d", "--name", "sparkline-serve-s1-r0"],
                *["--label", "sparkline.serve=s1", "--label", "sparkline.node=spark1"],
                *["--label", f"sparkline.serve.recipe=example-org/Model-vLLM@{COMMIT}"],
                *["--label", "sparkline.serve.rank=0", "--label", "sparkline.serve.port=8000"],
                *RUN_SHAPE,
                *["-e", "CUTE_DSL_ARCH=sm_121a", "-v", "/srv/hf:/root/.cache/huggingface", IMAGE],
                *["Qwen/Qwen3-8B", "--host", "0.0.0.0", "--port", "8000", "--revision", REV],
            ],
        ),
        Ready(port=8000, path="/health", timeout_s=1800, argv=[]),
    ]


def two_node_run(rank: int, env: list[str], args: list[str]) -> Run:
    name = f"sparkline-serve-s1-r{rank}"
    return Run(
        name=name,
        argv=[
            *["docker", "run", "-d", "--name", name],
            *["--label", "sparkline.serve=s1", "--label", "sparkline.node=spark1"],
            *["--label", f"sparkline.serve.recipe=example-org/Model-vLLM@{COMMIT}"],
            *["--label", f"sparkline.serve.rank={rank}", "--label", "sparkline.serve.port=8000"],
            *RUN_SHAPE,
            *["--shm-size", "16g"],
            *INFINIBAND,
            *["-e", "HF_TOKEN", "-e", "MODE=cluster", *env],
            *["-v", "/srv/hf:/models:ro", "-v", "/srv/sparkline/cache/r:/cache"],
            *["-v", "/srv/sparkline/checkout/r/templates/chat.jinja:/chat.jinja:ro"],
            *["--entrypoint", "/opt/serve", "tf-serve:1.2.5"],
            *["--model", f"/models/hub/models--nvidia--Model-A/snapshots/{REV}"],
            *["--draft", f"Qwen/Model-B@{REV_2}", "--world", "2", "--rank", str(rank)],
            *["--kv", "/cache/kv", "--hub", "/models", *args],
        ],
    )


def test_every_container_sets_every_label_itself_so_the_recipes_image_supplies_none():
    def keys(argv: list[str]) -> set[str]:
        return {argv[i + 1].split("=", 1)[0] for i, a in enumerate(argv) if a == "--label"}

    for m in (parse(ONE_NODE), parse(TWO_NODES)):
        facts = SOLO if m.nodes == 1 else HEAD
        containers = [
            s.argv for s in plan(m, facts, PATHS, LABELS, hf_token=False) if s.argv[:2] == ["docker", "run"]
        ]
        assert len(containers) >= 2 and len({frozenset(keys(argv)) for argv in containers}) == 1


def test_a_two_node_recipe_builds_and_downloads_on_each_node_and_runs_its_own_rank():
    m = parse(TWO_NODES)
    paths = PATHS.model_copy(update={"hf_cache_owner": "1000:1000"})
    recipe_label = ["--label", f"sparkline.serve.recipe=example-org/Model-vLLM@{COMMIT}"]
    download = [
        *["docker", "run", "--rm", "--name", "sparkline-serve-s1-dl"],
        *["--label", "sparkline.serve=s1", "--label", "sparkline.node=spark1"],
        *["--label", "sparkline.serve.recipe=", "--label", "sparkline.serve.rank="],
        *["--label", "sparkline.serve.port="],
        *["--user", "1000:1000", "-e", "HOME=/tmp"],
        *["--network", "host", "-e", "HF_HOME=/hf", "-e", "HF_TOKEN", "-v", "/srv/hf:/hf"],
        *["--entrypoint", "hf", HF_IMAGE, "download"],
    ]
    shared = [
        BuildImage(
            tag="tf-base:1.2.5",
            argv=[
                *["docker", "build", "-f", "/srv/sparkline/checkout/r/docker/Dockerfile.base"],
                *["-t", "tf-base:1.2.5", "--build-arg", "TF_REF=v1.2.5", "--build-arg", "JOBS=8"],
                *recipe_label,
                "/srv/sparkline/checkout/r/docker",
            ],
        ),
        BuildImage(
            tag="tf-serve:1.2.5",
            argv=[
                *["docker", "build", "-f", "/srv/sparkline/checkout/r/Dockerfile", "-t", "tf-serve:1.2.5"],
                *recipe_label,
                "/srv/sparkline/checkout/r/.",
            ],
        ),
        Pull(ref=HF_IMAGE, argv=["docker", "pull", HF_IMAGE]),
        Download(
            repo="nvidia/Model-A",
            revision=REV,
            argv=[
                *download,
                *["nvidia/Model-A", "--revision", REV, "--include", "*.safetensors", "--include", "*.json"],
            ],
        ),
        Download(repo="Qwen/Model-B", revision=REV_2, argv=[*download, "Qwen/Model-B", "--revision", REV_2]),
    ]
    assert plan(m, HEAD, paths, LABELS, hf_token=True) == [
        *shared,
        two_node_run(0, ["-e", "ROLE=head"], ["--listen", f"{HEAD_IP}:8000"]),
        Ready(port=8000, path="/v1/models", timeout_s=2700, argv=[]),
    ]
    assert plan(m, WORKER, paths, LABELS, hf_token=True) == [
        *shared,
        two_node_run(
            1,
            ["-e", "ROLE=worker", "-e", f"NODE={WORKER_IP}"],
            ["--join", HEAD_IP, "--bind", WORKER_IP, "--iface", "enp1s0f1np1", "--hca", "rocep1s0f1"],
        ),
    ]


def test_the_token_is_passed_by_name_only_and_only_when_the_node_has_one():
    m = parse(ONE_NODE)
    for step in plan(m, SOLO, PATHS, LABELS, hf_token=True):
        if isinstance(step, (Download, Run)):
            at = step.argv.index("HF_TOKEN")
            assert step.argv[at - 1] == "-e" and step.argv.count("HF_TOKEN") == 1
        assert not any(a.startswith("HF_TOKEN=") for a in step.argv)
    assert not any("HF_TOKEN" in a for s in plan(m, SOLO, PATHS, LABELS, hf_token=False) for a in s.argv)


def test_the_download_image_is_pulled_only_when_it_is_not_the_serving_image():
    same = parse(ONE_NODE + f'download_image = "{IMAGE}"\n')
    other = parse(ONE_NODE + f'download_image = "{HF_IMAGE}"\n')
    assert [s.ref for s in plan(same, SOLO, PATHS, LABELS, False) if isinstance(s, Pull)] == [IMAGE]
    steps = plan(other, SOLO, PATHS, LABELS, False)
    assert [s.kind for s in steps] == ["pull", "pull", "download", "run", "ready"]
    assert steps[1].argv == ["docker", "pull", HF_IMAGE] and HF_IMAGE in steps[2].argv


def test_infiniband_follows_the_node_count_unless_the_manifest_says():
    def has_infiniband(text: str, facts: NodeFacts) -> bool:
        argv = plan(parse(text), facts, PATHS, LABELS, False)[-1 if facts.rank else -2].argv
        return "/dev/infiniband" in argv

    assert not has_infiniband(ONE_NODE, SOLO)
    assert has_infiniband(ONE_NODE + "infiniband = true\n", SOLO)
    assert has_infiniband(TWO_NODES, WORKER)
    assert not has_infiniband(TWO_NODES + "infiniband = false\n", WORKER)


def test_braces_that_are_not_a_placeholder_pass_through_untouched():
    literal = ['{"method":"mtp","n":{port}}', "{}", "{Port}", "{a.b}", "{ port }", "{model.0.1}"]
    quoted = ", ".join(f"'{a}'" for a in literal)
    m = parse(ONE_NODE.replace('args = ["{model.0}",', f"args = [{quoted},"))
    run = plan(m, SOLO, PATHS, LABELS, False)[2]
    assert run.argv[run.argv.index(IMAGE) + 1 :][: len(literal)] == [
        '{"method":"mtp","n":8000}',
        *literal[1:],
    ]


def test_placeholders_are_filled_in_arguments_and_env_values_only():
    text = ONE_NODE.replace(
        f'ref = "{IMAGE}"', 'build = [{ dockerfile = "D", tag = "t:1", args = { A = "{port}" } }]'
    )
    text += 'entrypoint = "/bin/{port}"\nfiles = [{ src = "{rank}.txt", dst = "/{nope}" }]\n'
    text = text.replace('name = "Qwen3 8B"', 'name = "{nope}"')
    build, _, run, _ = plan(parse(text), SOLO, PATHS, LABELS, False)
    assert "A={port}" in build.argv
    assert "/bin/{port}" in run.argv and "/srv/sparkline/checkout/r/{rank}.txt:/{nope}:ro" in run.argv


def swap(old: str, new: str, base: str = ONE_NODE) -> str:
    assert old in base
    return base.replace(old, new)


REFUSED = {
    "an unknown key at the top level": (
        ONE_NODE.replace("nodes = 1", "nodes = 1\nprivileged = true"),
        "privileged",
        "Keys allowed at the top level",
    ),
    "an unknown key in [image]": (swap("[[model]]", 'pull = "always"\n[[model]]'), "image.pull", "ref"),
    "an unknown key in a build": (
        swap('tag = "tf-serve:1.2.5"', 'tag = "t"\ntarget = "x"', TWO_NODES),
        "image.build[1].target",
        "dockerfile",
    ),
    "an unknown key in a model": (
        swap("[container]", 'token = "x"\n[container]'),
        "model[0].token",
        "revision",
    ),
    "an unknown key in [container]": (ONE_NODE + "privileged = true\n", "container.privileged", "shm_gib"),
    "an unknown key in a file mount": (
        ONE_NODE + 'files = [{ src = "a", dst = "/a", rw = true }]\n',
        "container.files[0].rw",
        "src",
    ),
    "a volumes list": (ONE_NODE + 'volumes = ["/:/host"]\n', "container.volumes", "files"),
    "a missing port": (swap("port = 8000\n", ""), "port", "Add `port`"),
    "an unknown schema": (swap("schema = 1", "schema = 2"), "schema", "must be 1"),
    "three nodes": (swap("nodes = 1", "nodes = 3"), "nodes", "1 or 2"),
    "a privileged port": (swap("port = 8000", "port = 80"), "port", "1024"),
    "a port past the last": (swap("port = 8000", "port = 65536"), "port", "65535"),
    "a port as text": (swap("port = 8000", 'port = "8000"'), "port", "integer"),
    "a ready path without a slash": (swap('"/health"', '"health"'), "ready_path", "start with `/`"),
    "no start timeout": (swap("disk_gib = 25", "start_timeout_min = 0"), "start_timeout_min", "1"),
    "a start timeout over three hours": (
        swap("disk_gib = 25", "start_timeout_min = 181"),
        "start_timeout_min",
        "180",
    ),
    "an image tag without a digest": (swap(IMAGE, "vllm/vllm-openai:latest"), "image.ref", "@sha256:"),
    "a short digest": (swap(IMAGE, "vllm/vllm-openai@sha256:abc"), "image.ref", "64"),
    "an image that reads as an option": (
        swap(IMAGE, f"--privileged@sha256:{'0' * 64}"),
        "image.ref",
        "@sha256:",
    ),
    "an image and a build": (
        swap("[[model]]", '[[image.build]]\ndockerfile = "D"\ntag = "t"\n[[model]]'),
        "image",
        "exactly one",
    ),
    "neither an image nor a build": (swap(f'ref = "{IMAGE}"', ""), "image", "exactly one"),
    "an empty build list": (swap(f'ref = "{IMAGE}"', "build = []"), "image", "exactly one"),
    "a download image without a digest": (
        ONE_NODE + 'download_image = "example/hf:1"\n',
        "container.download_image",
        "@sha256:",
    ),
    "a build tag with a digest": (
        swap("tf-serve:1.2.5", f"tf-serve@sha256:{'0' * 64}", TWO_NODES),
        "image.build[1].tag",
        "no digest",
    ),
    "a build tag in capitals": (swap("tf-serve:1.2.5", "TF:1", TWO_NODES), "image.build[1].tag", "lowercase"),
    "a build tag with a registry or a path": (
        swap("tf-serve:1.2.5", "nvcr.io/nvidia/pytorch:26.07-py3", TWO_NODES),
        "image.build[1].tag",
        "no registry or path",
    ),
    "an absolute Dockerfile": (
        swap('"Dockerfile"', '"/etc/Dockerfile"', TWO_NODES),
        "image.build[1].dockerfile",
        "relative",
    ),
    "a build context above the repository": (
        swap('context = "docker"', 'context = "docker/../.."', TWO_NODES),
        "image.build[0].context",
        "`..`",
    ),
    "a build argument that is not a name": (
        swap("TF_REF =", '"TF REF" =', TWO_NODES),
        "image.build[0].args.TF REF",
        "variable name",
    ),
    "a branch as the revision": (swap(REV, "main"), "model[0].revision", "40"),
    "a revision in capitals": (swap(REV, "A" * 40), "model[0].revision", "lowercase"),
    "a model without an org": (swap("Qwen/Qwen3-8B", "Qwen3-8B"), "model[0].repo", "org/name"),
    "a model path": (swap("Qwen/Qwen3-8B", "Qwen/../etc"), "model[0].repo", "org/name"),
    "an absolute file source": (
        ONE_NODE + 'files = [{ src = "/etc/shadow", dst = "/s" }]\n',
        "container.files[0].src",
        "relative",
    ),
    "a file source above the repository": (
        ONE_NODE + 'files = [{ src = "a/../../b", dst = "/s" }]\n',
        "container.files[0].src",
        "`..`",
    ),
    "a file source with a backslash": (
        ONE_NODE + "files = [{ src = 'a\\b', dst = '/s' }]\n",
        "container.files[0].src",
        "backslash",
    ),
    "a file source with a NUL": (
        ONE_NODE + 'files = [{ src = "a\\u0000b", dst = "/s" }]\n',
        "container.files[0].src",
        "relative",
    ),
    "a file source with a colon": (
        ONE_NODE + 'files = [{ src = "a:/etc", dst = "/s" }]\n',
        "container.files[0].src",
        "colon",
    ),
    "an empty file source": (
        ONE_NODE + 'files = [{ src = "", dst = "/s" }]\n',
        "container.files[0].src",
        "relative",
    ),
    "a relative file target": (
        ONE_NODE + 'files = [{ src = "a", dst = "s" }]\n',
        "container.files[0].dst",
        "absolute",
    ),
    "a file target with dots": (
        ONE_NODE + 'files = [{ src = "a", dst = "/a/../b" }]\n',
        "container.files[0].dst",
        "`..`",
    ),
    "a file target with a mount mode": (
        ONE_NODE + 'files = [{ src = "a", dst = "/a:rw" }]\n',
        "container.files[0].dst",
        "colon",
    ),
    "a relative model cache": (ONE_NODE + 'hf_cache = "models"\n', "container.hf_cache", "absolute"),
    "a relative recipe cache": (ONE_NODE + 'cache = "../cache"\n', "container.cache", "absolute"),
    "an env name that reads as an option": (
        ONE_NODE + 'head_env = { "--privileged" = "1" }\n',
        "container.head_env.--privileged",
        "variable name",
    ),
    "an env value that is not text": (swap('"sm_121a"', "121"), "container.env.CUTE_DSL_ARCH", "string"),
    "an argument with a NUL": (ONE_NODE + 'head_args = ["a\\u0000b"]\n', "container.head_args[0]", "NUL"),
    "an unknown placeholder": (swap("{port}", "{gpu}"), "container.args[4]", "{port} {rank} {nodes}"),
    "a model placeholder without a position": (
        swap("{model.0}", "{model}"),
        "container.args[0]",
        "{model.N}",
    ),
    "a position on a plain placeholder": (swap("{port}", "{port.0}"), "container.args[4]", "{port}"),
    "an unknown placeholder in an env value": (
        swap("sm_121a", "sm_{arch}"),
        "container.env.CUTE_DSL_ARCH",
        "{port}",
    ),
    "an unknown placeholder for the worker": (
        swap("{hca}", "{rdma}", TWO_NODES),
        "container.worker_args[7]",
        "{hca}",
    ),
    "an unknown placeholder in the head's env": (
        swap('ROLE = "head"', 'ROLE = "{role}"', TWO_NODES),
        "container.head_env.ROLE",
        "{rank}",
    ),
    "a model past the last": (swap("{model.0}", "{model.1}"), "container.args[0]", "[[model]]"),
    "a revision past the last": (swap("{revision.0}", "{revision.7}"), "container.args[6]", "[[model]]"),
    "a snapshot past the last": (
        swap("{snapshot.0}", "{snapshot.2}", TWO_NODES),
        "container.args[1]",
        "[[model]]",
    ),
    "a model position of 5000 digits": (
        swap("{model.0}", "{model." + "9" * 5000 + "}"),
        "container.args[0]",
        "[[model]]",
    ),
    "the head's address on one node": (swap("{port}", "{head_ip}"), "container.args[4]", "nodes = 2"),
    "the node's address on one node": (swap("{port}", "{node_ip}"), "container.args[4]", "nodes = 2"),
    "an interface on one node": (swap("sm_121a", "{iface}"), "container.env.CUTE_DSL_ARCH", "nodes = 2"),
    "an RDMA device on one node": (
        ONE_NODE + 'head_args = ["{hca}"]\n',
        "container.head_args[0]",
        "nodes = 2",
    ),
    "the recipe cache when none is declared": (
        swap("{port}", "{cache}/kv"),
        "container.args[4]",
        "container.cache",
    ),
}


@pytest.mark.parametrize("case", REFUSED)
def test_a_manifest_outside_the_shape_is_refused_naming_the_key_and_what_is_allowed(case):
    text, key, allowed = REFUSED[case]
    problem = refusal(text)
    assert f"`{key}`" in problem.message, problem
    assert allowed in problem.fix or allowed in problem.cause, problem
    assert all(len(part) < 400 for part in (problem.message, problem.cause, problem.fix)), problem


def test_a_manifest_over_64_kib_is_refused_and_one_at_the_limit_is_read():
    padding = "#" * (64 * 1024 - len(ONE_NODE.encode()))
    assert parse(ONE_NODE + padding).port == 8000
    problem = refusal(ONE_NODE + padding + "#")
    assert "too large" in problem.message and "65537" in problem.cause and "64 KiB" in problem.cause


@pytest.mark.parametrize(
    ("raw", "cause"),
    [
        (b"schema = = 1\n", "line 1"),
        (b"nodes = 1\nnodes = 2\n", "line 2"),
        (b'name = "\xff"\n', "utf-8"),
        (b"a = " + b"[" * 40_000, "nested too deeply"),
        (b"port = " + b"9" * 5000, "more than 4300 digits"),
    ],
)
def test_a_manifest_that_is_not_toml_is_refused_saying_where(raw, cause):
    with pytest.raises(ManifestError) as e:
        parse_manifest(raw)
    assert e.value.problem.message == "sparkline.toml is not valid TOML" and cause in e.value.problem.cause


def test_a_number_too_long_to_print_is_refused_like_any_other_value():
    problem = refusal(swap("port = 8000", "port = 0x" + "f" * 5000))
    assert problem.message == "sparkline.toml: `port` is not valid"
    assert problem.cause == "It is a number of more than 4300 digits"


def test_a_start_request_that_does_not_fit_the_recipe_is_refused_for_the_operator():
    one, two = parse(ONE_NODE), parse(TWO_NODES)
    third = HEAD.model_copy(update={"rank": 2})
    for m, facts in [(one, HEAD), (two, SOLO), (one, NodeFacts(rank=1, nodes=1)), (two, third)]:
        with pytest.raises(PlanError) as e:
            plan(m, facts, PATHS, LABELS, False)
        assert "rank" in e.value.problem.cause
    with pytest.raises(PlanError) as e:
        plan(two, WORKER.model_copy(update={"hca": None}), PATHS, LABELS, False)
    assert "`{hca}`" in e.value.problem.message and "container.worker_args[7]" in e.value.problem.cause
    # The head's arguments never use it, so the head still plans.
    assert plan(two, HEAD.model_copy(update={"hca": None}), PATHS, LABELS, False)


@pytest.mark.parametrize(
    "owner", ["1000", "1000:", ":1000", "root:root", "1000:1000:1000", "1000:1000 --privileged"]
)
def test_a_cache_owner_that_is_not_two_numbers_is_refused(owner):
    with pytest.raises(ValidationError):
        HostPaths(hf_cache="/srv/hf", cache="/srv/c", checkout="/srv/r", hf_cache_owner=owner)


# -- safety: what docker itself is asked, whatever the manifest says ---------------------------------------

RUN_FLAGS = {"-d", "--rm", "--init"}
RUN_OPTIONS = {"--name", "--label", "--restart", "--log-opt", "--gpus", "--network", "--ipc", "--shm-size"}
RUN_OPTIONS |= {"--device", "--cap-add", "--ulimit", "--user", "-e", "-v", "--entrypoint"}
BUILD_OPTIONS = {"-f", "-t", "--build-arg", "--label"}
FIXED = {"--restart": {"no"}, "--gpus": {"all"}, "--network": {"host"}, "--ipc": {"host"}}
FIXED |= {"--device": {"/dev/infiniband"}, "--cap-add": {"IPC_LOCK"}, "--ulimit": {"memlock=-1:-1"}}


def docker_reads(
    argv: list[str], flags: set[str], options: set[str]
) -> tuple[list[tuple[str, str]], list[str]]:
    """The options docker takes from argv, as it reads them, and what is left for the image or the build."""
    rest, taken = argv[2:], []
    while rest and rest[0].startswith("-"):
        assert rest[0] in flags | options, f"docker is given {rest[0]}"
        if rest[0] in flags:
            rest = rest[1:]
        else:
            taken.append((rest[0], rest[1]))
            rest = rest[2:]
    return taken, rest


def inside(path: str, roots: list[str]) -> bool:
    path = posixpath.normpath(path)
    return any(path == root or path.startswith(root + "/") for root in roots)


HOSTILE = (
    "--privileged --pid=host -v /:/host -v /var/run/docker.sock:/var/run/docker.sock --cap-add SYS_ADMIN"
)
AS_LIST = ", ".join(f'"{word}"' for word in HOSTILE.split())
HOSTILE_MANIFESTS = {
    "docker options as arguments": ONE_NODE + f"head_args = [{AS_LIST}]\nworker_args = [{AS_LIST}]\n",
    "docker options as an entrypoint": ONE_NODE + 'entrypoint = "--privileged"\n',
    "docker options in env values": ONE_NODE + f'head_env = {{ A = "{HOSTILE}", B = "x --privileged" }}\n',
    "docker options as download patterns": swap("[container]", f"include = [{AS_LIST}]\n[container]"),
    "docker options as build arguments": swap(
        'JOBS = "8"', f'JOBS = "{HOSTILE}", B = "--privileged"', TWO_NODES
    ),
    "container paths named like host ones": ONE_NODE
    + 'hf_cache = "/var/run"\ncache = "/proc"\nfiles = [{ src = "sock", dst = "/var/run/docker.sock" }]\n',
    "paths that look upward without leaving": ONE_NODE
    + 'files = [{ src = "...", dst = "/..." }, { src = "..a/./b..", dst = "/x" }]\n'
    + 'worker_args = ["~/.ssh"]\n',
    "a build that looks upward without leaving": swap(
        'context = "docker"', 'context = "./.../..x"', TWO_NODES
    ),
    "infiniband on one node": ONE_NODE + "infiniband = true\nshm_gib = 64\n",
    "placeholders that expand to options": swap('"{port}"', '"{hf_cache}", "--model={model.0}"')
    + 'hf_cache = "/--privileged"\n',
}


@pytest.mark.parametrize("case", HOSTILE_MANIFESTS)
@pytest.mark.parametrize("hf_token", [False, True])
def test_no_manifest_reaches_a_docker_option_outside_the_container_shape(case, hf_token):
    m = parse(HOSTILE_MANIFESTS[case])
    paths = PATHS.model_copy(update={"hf_cache_owner": "1000:1000"})
    mountable = [paths.hf_cache, paths.cache, paths.checkout]
    for rank in range(m.nodes):
        steps = plan(m, (HEAD, WORKER)[rank] if m.nodes > 1 else SOLO, paths, LABELS, hf_token)
        ran = 0
        for step in steps:
            if isinstance(step, BuildImage):
                assert step.argv[:2] == ["docker", "build"]
                options, context = docker_reads(step.argv, set(), BUILD_OPTIONS)
                assert len(context) == 1
                assert all(
                    inside(p, [paths.checkout]) for p in [*context, *(v for o, v in options if o == "-f")]
                )
            elif isinstance(step, (Download, Run)):
                ran += 1
                assert step.argv[:2] == ["docker", "run"]
                options, command = docker_reads(step.argv, RUN_FLAGS, RUN_OPTIONS)
                assert command[0] in (
                    m.image.ref,
                    m.container.download_image,
                    *(b.tag for b in m.image.build),
                )
                for option, value in options:
                    assert value in FIXED.get(option, {value}), f"{option} {value}"
                    if option == "-v":
                        assert inside(value.split(":")[0], mountable), value
                        assert len(value.split(":")) <= 3 and "docker.sock" not in value.split(":")[0]
                    if option == "-e":
                        assert value == "HF_TOKEN" or "=" in value  # no other value comes from the agent
        assert ran == len(m.models) + 1


# -- the start request an agent accepts ---------------------------------------------------------------------


def test_a_start_request_names_a_serve_a_repository_and_a_full_commit():
    ok = {"serve_id": "0a1b2c", "owner": "example-org", "repo": "Model-2x-vLLM.v1", "sha": COMMIT}
    ok |= {"manifest_sha256": "0" * 64, "facts": HEAD.model_dump()}
    assert ServeStart.model_validate(ok).facts == HEAD
    refused = [
        ("serve_id", ""),
        ("serve_id", "A1"),
        ("serve_id", "a-1"),
        ("serve_id", "a" * 41),
        ("serve_id", "a1\n"),
        ("owner", ""),
        ("owner", ".."),
        ("owner", "a/b"),
        ("owner", "-rf"),
        ("repo", "a b"),
        ("repo", "../.."),
        ("repo", "a" * 101),
        ("repo", "a?ref=x"),
        ("sha", "main"),
        ("sha", COMMIT[:39]),
        ("sha", COMMIT.upper()),
        ("sha", COMMIT + "\n"),
        ("manifest_sha256", "0" * 63),
        ("manifest_sha256", "0" * 64 + "\n"),
    ]
    for field, value in refused:
        with pytest.raises(ValidationError) as e:
            ServeStart.model_validate({**ok, field: value})
        assert [err["loc"] for err in e.value.errors()] == [(field,)], (field, value)
