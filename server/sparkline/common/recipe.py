"""A servable recipe: the ``sparkline.toml`` manifest at the root of its repository, and the docker commands
Sparkline runs for it on one node.

Pure, no I/O. The console plans a start to show it and each agent plans its own rank to run it, both with
``plan``, so the preview and the run cannot differ. A manifest chooses an image, its arguments, its
environment and files from its own checkout. Every docker option is written here and none comes from the
manifest: no ``--privileged``, no host path, no Docker socket, no ``--pid host``.
"""

from __future__ import annotations

import re
import tomllib
from collections.abc import Callable
from typing import Annotated, Literal, NamedTuple, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)

from sparkline.common.schema import UNIFIED_HEADROOM_BYTES, NodeFacts, Problem, ServingProfile

MAX_MANIFEST_BYTES = 64 * 1024


class RecipeError(Exception):
    def __init__(self, problem: Problem) -> None:
        super().__init__(f"{problem.message}: {problem.cause}")
        self.problem = problem


class ManifestError(RecipeError):
    """``sparkline.toml`` is refused. The problem is written for the recipe's author."""


class PlanError(RecipeError):
    """The node facts do not fit the manifest. The problem is written for the operator."""


# ---------------------------------------------------------------------------
# Constrained strings: checked once when the manifest is parsed, trusted after
# ---------------------------------------------------------------------------


def _checked(rule: str, ok: Callable[[str], bool]) -> AfterValidator:
    def check(v: str) -> str:
        if not ok(v):
            raise ValueError(rule)
        return v

    return AfterValidator(check)


def _matches(pattern: str) -> Callable[[str], bool]:
    return lambda v: re.fullmatch(pattern, v, re.ASCII) is not None


def _stays_below(v: str, refused: str) -> bool:
    return ".." not in v.split("/") and not set(v) & set(refused)


# A colon would split the `-v host:container:mode` these paths are written into.
RelPath = Annotated[
    str,
    _checked(
        "must be a path inside the recipe repository: relative, with no `..` segment, backslash or colon",
        lambda v: bool(v) and not v.startswith("/") and _stays_below(v, "\\:\0"),
    ),
]
ContainerPath = Annotated[
    str,
    _checked(
        "must be an absolute path inside the container, with no `..` segment or colon",
        lambda v: v.startswith("/") and _stays_below(v, ":\0"),
    ),
]
PinnedRef = Annotated[
    str,
    _checked(
        "must be an image reference that ends in `@sha256:` and 64 lowercase hex digits; "
        "`docker buildx imagetools inspect <image>` prints the digest",
        _matches(r"[A-Za-z0-9][\w./:-]*@sha256:[0-9a-f]{64}"),
    ),
]
LocalTag = Annotated[
    str,
    _checked(
        "must be a local image tag such as `my-recipe:1.0`: a lowercase name with no `/`, so no registry or "
        "path, an optional `:tag`, no digest",
        _matches(r"[a-z0-9][a-z0-9._-]*(:\w[\w.-]{0,127})?"),
    ),
]
Sha = Annotated[
    str,
    _checked(
        "must be a full commit hash, 40 lowercase hex digits, not a branch or a tag",
        _matches(r"[0-9a-f]{40}"),
    ),
]
_HF_PART = r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}"
HfRepoId = Annotated[
    str,
    _checked(
        "must be a Hugging Face repository id, `org/name` (at most 96 characters per part, no `..`)",
        lambda v: re.fullmatch(rf"{_HF_PART}/{_HF_PART}", v, re.ASCII) is not None and ".." not in v,
    ),
]
EnvName = Annotated[
    str,
    _checked(
        "must be a variable name: letters, digits and underscores, not starting with a digit",
        _matches(r"[A-Za-z_]\w*"),
    ),
]
UrlPath = Annotated[str, _checked("must start with `/` and hold no space", _matches(r"/[!-~]*"))]
# A NUL cannot be passed in a process argument.
Text = Annotated[str, _checked("must not contain a NUL character", lambda v: "\0" not in v)]
UidGid = Annotated[str, _checked("must be `<uid>:<gid>` in digits", _matches(r"\d+:\d+"))]


# ---------------------------------------------------------------------------
# The manifest
# ---------------------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Build(_Strict):
    dockerfile: RelPath
    context: RelPath = "."
    tag: LocalTag
    args: dict[EnvName, Text] = Field(default_factory=dict)


class Image(_Strict):
    ref: PinnedRef | None = None  # pulled
    build: list[Build] = Field(default_factory=list)  # built on each node, in order; the last tag runs

    @model_validator(mode="after")
    def _one_source(self) -> Self:
        if (self.ref is None) == (not self.build):
            raise ValueError("must have exactly one of `ref` and `[[image.build]]`")
        return self


class Model(_Strict):
    repo: HfRepoId
    revision: Sha
    include: list[Text] = Field(default_factory=list)


class FileMount(_Strict):
    src: RelPath  # in the recipe checkout
    dst: ContainerPath


class Container(_Strict):
    entrypoint: Text | None = None
    args: list[Text] = Field(default_factory=list)
    env: dict[EnvName, Text] = Field(default_factory=dict)
    head_args: list[Text] = Field(default_factory=list)  # appended for rank 0
    worker_args: list[Text] = Field(default_factory=list)  # appended for every other rank
    head_env: dict[EnvName, Text] = Field(default_factory=dict)
    worker_env: dict[EnvName, Text] = Field(default_factory=dict)
    shm_gib: int | None = Field(default=None, ge=1)
    infiniband: bool | None = None  # None: when nodes > 1
    hf_cache: ContainerPath = "/root/.cache/huggingface"  # where the node's Hugging Face cache is mounted
    hf_cache_ro: bool = False
    cache: ContainerPath | None = None  # where the per-recipe cache directory is mounted
    files: list[FileMount] = Field(default_factory=list)
    download_image: PinnedRef | None = None  # an image with the `hf` CLI, when the serving image has none


class Manifest(_Strict):
    schema_: Literal[1] = Field(alias="schema")
    name: str | None = None  # None: the repository name
    nodes: Literal[1, 2]
    port: int = Field(ge=1024, le=65535)  # where the API answers on the head node
    ready_path: UrlPath = "/v1/models"
    min_available_gib: int = Field(ge=0)  # MemAvailable each node needs before the start
    disk_gib: int | None = Field(default=None, ge=0)
    start_timeout_min: int = Field(default=30, ge=1, le=180)
    head_delay_s: int = Field(default=0, ge=0, le=600)  # two nodes: wait after the worker's container is up
    image: Image
    models: list[Model] = Field(default_factory=list, alias="model")
    container: Container = Field(default_factory=Container)
    capacity: ServingProfile | None = None

    @field_validator("capacity")
    @classmethod
    def _fits_deployment(cls, p: ServingProfile | None, info: ValidationInfo) -> ServingProfile | None:
        if p is None:
            return None
        if p.ranks != info.data.get("nodes"):
            raise ValueError("must set `capacity.ranks` to the recipe's `nodes` count")
        needed = (p.bytes_per_rank + UNIFIED_HEADROOM_BYTES + 2**30 - 1) // 2**30
        if info.data.get("min_available_gib", 0) < needed:
            raise ValueError(
                f"needs `min_available_gib` of at least {needed} for each rank and the OS reserve"
            )
        if p.pool_tokens < p.partitions * p.block_tokens:
            raise ValueError("must allow at least one complete cache block in each partition")
        return p


_TABLES: dict[tuple[str, ...], type[BaseModel]] = {
    (): Manifest,
    ("image",): Image,
    ("image", "build"): Build,
    ("model",): Model,
    ("capacity",): ServingProfile,
    ("container",): Container,
    ("container", "files"): FileMount,
}


# ---------------------------------------------------------------------------
# Placeholders
# ---------------------------------------------------------------------------


class _Placeholder(NamedTuple):
    resolve: Callable[[Manifest, NodeFacts, str], str | None]  # None: nothing to fill it with
    indexed: bool = False  # written `{name.N}`
    cause: str = ""  # why a manifest cannot use it, and the fix
    fix: str = ""


def _interconnect(fact: str) -> _Placeholder:
    return _Placeholder(
        lambda m, facts, index: getattr(facts, fact) if m.nodes > 1 else None,
        cause="It describes the interconnect between two nodes, and the manifest says `nodes = 1`",
        fix="Remove the placeholder, or set `nodes = 2`",
    )


def _of_model(part: Callable[[Manifest, Model], str]) -> _Placeholder:
    def resolve(m: Manifest, facts: NodeFacts, index: str) -> str | None:
        # Compared as text: int() refuses a 5000-digit index, and a manifest has room for one.
        found = next((x for i, x in enumerate(m.models) if str(i) == index), None)
        return part(m, found) if found else None

    return _Placeholder(
        resolve,
        indexed=True,
        cause="The manifest has no `[[model]]` table at that position. They are counted from 0",
        fix="Use the position of a listed model, or add the `[[model]]` table",
    )


def _snapshot(m: Manifest, x: Model) -> str:
    return f"{m.container.hf_cache}/hub/models--{x.repo.replace('/', '--')}/snapshots/{x.revision}"


_PLACEHOLDERS: dict[str, _Placeholder] = {
    "port": _Placeholder(lambda m, facts, index: str(m.port)),
    "rank": _Placeholder(lambda m, facts, index: str(facts.rank)),
    "nodes": _Placeholder(lambda m, facts, index: str(m.nodes)),
    "head_ip": _interconnect("head_ip"),
    "node_ip": _interconnect("node_ip"),
    "iface": _interconnect("iface"),
    "hca": _interconnect("hca"),
    "model": _of_model(lambda m, x: x.repo),
    "revision": _of_model(lambda m, x: x.revision),
    "snapshot": _of_model(_snapshot),
    "hf_cache": _Placeholder(lambda m, facts, index: m.container.hf_cache),
    "cache": _Placeholder(
        lambda m, facts, index: m.container.cache,
        cause="`container.cache` is not set, so the recipe has no cache directory",
        fix="Set `container.cache` to the container path for it, or remove the placeholder",
    ),
}
_ALLOWED = " ".join(f"{{{n}.N}}" if p.indexed else f"{{{n}}}" for n, p in _PLACEHOLDERS.items())
# Only this form is a placeholder, so a JSON argument such as {"method":"mtp"} passes through untouched.
_PLACEHOLDER = re.compile(r"\{([a-z_]+)(?:\.(\d+))?\}", re.ASCII)
_EVERY_FACT = NodeFacts(rank=0, nodes=2, head_ip="-", node_ip="-", iface="-", hca="-")


def _short(text: str) -> str:
    return text if len(text) <= 80 else text[:77] + "..."


def _fill(m: Manifest, facts: NodeFacts, key: str, text: str) -> str:
    def value(match: re.Match[str]) -> str:
        index, written = match[2] or "", _short(match[0])
        entry = _PLACEHOLDERS.get(match[1])
        if entry is None or entry.indexed != bool(index):
            raise ManifestError(
                Problem(
                    message=f"sparkline.toml: unknown placeholder `{written}` in `{key}`",
                    cause="Sparkline fills only the placeholders it knows and refuses any other, "
                    "so that a typo never reaches the model server",
                    fix=f"Use one of {_ALLOWED}",
                )
            )
        got = entry.resolve(m, facts, index)
        if got is not None:
            return got
        if entry.resolve(m, _EVERY_FACT, index) is None:
            raise ManifestError(
                Problem(
                    message=f"sparkline.toml: `{written}` in `{key}` cannot be filled",
                    cause=entry.cause,
                    fix=entry.fix,
                )
            )
        raise PlanError(
            Problem(
                message=f"This node has no value for `{written}`",
                cause=f"The recipe uses it in `{key}`, and the start request carried none for this node",
                fix="Check that the interconnect between the two nodes is up, then start the recipe again",
            )
        )

    return _PLACEHOLDER.sub(value, text)


def _args_and_env(m: Manifest, facts: NodeFacts) -> tuple[list[str], dict[str, str]]:
    """This rank's container arguments and environment, placeholders filled."""
    side = "head" if facts.rank == 0 else "worker"
    args: list[str] = []
    env: dict[str, str] = {}
    for field in ("args", f"{side}_args"):
        values = getattr(m.container, field)
        args += [_fill(m, facts, f"container.{field}[{i}]", v) for i, v in enumerate(values)]
    for field in ("env", f"{side}_env"):
        values = getattr(m.container, field)
        env |= {k: _fill(m, facts, f"container.{field}.{k}", v) for k, v in values.items()}
    return args, env


# ---------------------------------------------------------------------------
# Parsing
# ---------------------------------------------------------------------------


def _key(loc: tuple[int | str, ...]) -> str:
    out = ""
    for part in loc:
        if isinstance(part, int):
            out += f"[{part}]"
        elif part != "[key]":  # pydantic's marker for a refused dict key, which is already in loc
            out += f".{part}"
    return out.lstrip(".")


def _refusal(e: ValidationError) -> Problem:
    first = e.errors()[0]
    loc, key = first["loc"], _short(_key(first["loc"]))
    if first["type"] == "extra_forbidden":
        parent = tuple(p for p in loc[:-1] if isinstance(p, str))
        table = _TABLES[parent]
        allowed = ", ".join(sorted(f.alias or name for name, f in table.model_fields.items()))
        return Problem(
            message=f"sparkline.toml: unknown key `{key}`",
            cause="Sparkline refuses a manifest with a key it does not know, "
            "so that a typo is never ignored silently",
            fix="Remove it or correct its name. Keys allowed "
            f"{f'in `{".".join(parent)}`' if parent else 'at the top level'}: {allowed}",
        )
    if first["type"] == "missing":
        return Problem(
            message=f"sparkline.toml: `{key}` is missing",
            cause="The key is required and has no default",
            fix=f"Add `{key}` to sparkline.toml",
        )
    rule = first["msg"].removeprefix("Value error, ").replace("Input should", "must", 1)
    try:
        shown = _short(repr(first["input"]))
    except ValueError:  # Python refuses to print an integer of more than 4300 digits
        shown = "a number of more than 4300 digits"
    return Problem(
        message=f"sparkline.toml: `{key}` is not valid",
        cause=f"It is {shown}",
        fix=f"`{key}` {rule}",
    )


def parse_manifest(raw: bytes) -> Manifest:
    """The manifest in a recipe's ``sparkline.toml``, or ManifestError saying what its author must change."""
    if len(raw) > MAX_MANIFEST_BYTES:
        raise ManifestError(
            Problem(
                message="sparkline.toml is too large",
                cause=f"It is {len(raw)} bytes, and Sparkline reads at most {MAX_MANIFEST_BYTES} (64 KiB)",
                fix="Keep only the declared keys in it. Long text belongs in a file of the repository, "
                "mounted with `container.files`",
            )
        )
    try:
        data = tomllib.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError) as e:  # ValueError: not UTF-8, not TOML, or a number too long to read
        if isinstance(e, RecursionError):
            cause = "Values are nested too deeply"
        elif isinstance(e, UnicodeDecodeError | tomllib.TOMLDecodeError):
            cause = str(e)
        else:
            cause = "A number in it has more than 4300 digits"
        raise ManifestError(
            Problem(
                message="sparkline.toml is not valid TOML",
                cause=cause,
                fix="Correct the syntax there and push the change",
            )
        ) from None
    try:
        m = Manifest.model_validate(data)
    except ValidationError as e:
        raise ManifestError(_refusal(e)) from None
    for rank in range(m.nodes):
        _args_and_env(m, _EVERY_FACT.model_copy(update={"rank": rank}))
    return m


# ---------------------------------------------------------------------------
# The plan: what one node runs, in order
# ---------------------------------------------------------------------------


class HostPaths(_Strict):
    """Directories on the node, chosen by its agent."""

    hf_cache: str
    cache: str  # this recipe's cache directory
    checkout: str  # the recipe repository at the served commit
    hf_cache_owner: UidGid | None = None  # downloads run as this user, so the cache gets no root-owned file


class Labels(_Strict):
    serve_id: str
    node_id: str
    owner: str
    repo: str
    sha: str


class Pull(_Strict):
    kind: Literal["pull"] = "pull"
    ref: str
    argv: list[str]


class BuildImage(_Strict):
    kind: Literal["build"] = "build"
    tag: str
    argv: list[str]


class Download(_Strict):
    kind: Literal["download"] = "download"
    repo: str
    revision: str
    argv: list[str]


class Run(_Strict):
    kind: Literal["run"] = "run"
    name: str  # of the container
    argv: list[str]


class Ready(_Strict):
    """Wait for the API to answer on the head node. Sparkline polls it; no command runs."""

    kind: Literal["ready"] = "ready"
    port: int
    path: str
    timeout_s: int
    argv: list[str] = Field(default_factory=list)


Step = Annotated[Pull | BuildImage | Download | Run | Ready, Field(discriminator="kind")]


def plan(m: Manifest, facts: NodeFacts, paths: HostPaths, labels: Labels, hf_token: bool) -> list[Step]:
    """The steps the node at ``facts.rank`` runs to serve the recipe. Rank 0 is the head."""
    if facts.nodes != m.nodes or not 0 <= facts.rank < m.nodes:
        raise PlanError(
            Problem(
                message="The start request does not fit the recipe",
                cause=f"The recipe runs on {m.nodes} node(s), and this node was asked to be rank "
                f"{facts.rank} of {facts.nodes}",
                fix="Start the recipe again from the Recipes page",
            )
        )
    c = m.container
    args, env = _args_and_env(m, facts)
    ours = ["--label", f"sparkline.serve={labels.serve_id}", "--label", f"sparkline.node={labels.node_id}"]
    recipe = ["--label", f"sparkline.serve.recipe={labels.owner}/{labels.repo}@{labels.sha}"]
    # A container takes its image's labels for every key the command leaves out, and the image is the
    # recipe's. So a download helper sets every label the agent reads, empty where it has no value.
    helper = [*ours, *(x for k in ("recipe", "rank", "port") for x in ("--label", f"sparkline.serve.{k}="))]
    # The name alone: docker copies the value from the agent's environment, so it is in no command line.
    token = ["-e", "HF_TOKEN"] if hf_token else []
    steps: list[Step] = []

    if m.image.ref:
        steps.append(Pull(ref=m.image.ref, argv=["docker", "pull", m.image.ref]))
    for b in m.image.build:
        argv = ["docker", "build", "-f", f"{paths.checkout}/{b.dockerfile}", "-t", b.tag]
        for k, v in b.args.items():
            argv += ["--build-arg", f"{k}={v}"]
        steps.append(BuildImage(tag=b.tag, argv=[*argv, *recipe, f"{paths.checkout}/{b.context}"]))
    image = m.image.ref or m.image.build[-1].tag

    downloader = c.download_image or image
    if downloader != image:
        steps.append(Pull(ref=downloader, argv=["docker", "pull", downloader]))
    user = ["--user", paths.hf_cache_owner, "-e", "HOME=/tmp"] if paths.hf_cache_owner else []
    for model in m.models:
        argv = ["docker", "run", "--rm", "--name", f"sparkline-serve-{labels.serve_id}-dl", *helper, *user]
        argv += ["--network", "host", "-e", "HF_HOME=/hf", *token, "-v", f"{paths.hf_cache}:/hf"]
        argv += ["--entrypoint", "hf", downloader, "download", model.repo, "--revision", model.revision]
        for pattern in model.include:
            argv += ["--include", pattern]
        steps.append(Download(repo=model.repo, revision=model.revision, argv=argv))

    name = f"sparkline-serve-{labels.serve_id}-r{facts.rank}"
    argv = ["docker", "run", "-d", "--name", name, *ours, *recipe]
    argv += ["--label", f"sparkline.serve.rank={facts.rank}", "--label", f"sparkline.serve.port={m.port}"]
    argv += ["--restart", "no", "--init", "--log-opt", "max-size=100m", "--log-opt", "max-file=3"]
    argv += ["--gpus", "all", "--network", "host", "--ipc", "host"]
    if c.shm_gib:
        argv += ["--shm-size", f"{c.shm_gib}g"]
    if m.nodes > 1 if c.infiniband is None else c.infiniband:
        argv += ["--device", "/dev/infiniband", "--cap-add", "IPC_LOCK", "--ulimit", "memlock=-1:-1"]
    argv += token
    for k, v in env.items():
        argv += ["-e", f"{k}={v}"]
    argv += ["-v", f"{paths.hf_cache}:{c.hf_cache}{':ro' if c.hf_cache_ro else ''}"]
    if c.cache:
        argv += ["-v", f"{paths.cache}:{c.cache}"]
    for f in c.files:
        argv += ["-v", f"{paths.checkout}/{f.src}:{f.dst}:ro"]
    if c.entrypoint is not None:
        argv += ["--entrypoint", c.entrypoint]
    steps.append(Run(name=name, argv=[*argv, image, *args]))

    if facts.rank == 0:
        steps.append(Ready(port=m.port, path=m.ready_path, timeout_s=m.start_timeout_min * 60))
    return steps
