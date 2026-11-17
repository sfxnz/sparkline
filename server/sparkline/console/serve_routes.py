"""Browser-facing recipe and serve API (/api/v1/recipes, /api/v1/serves)."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Path
from pydantic import Field

from ..common.schema import Preflight, Problem, RecipesView, Serve, ServeCreate
from .recipes import REPO_NAME, ServeError
from .serve import ServeManager

RepoName = Annotated[str, Path(pattern=REPO_NAME)]
ServeId = Annotated[str, Path(pattern=r"^[0-9a-z]{1,40}$")]


class ServeCreateBody(ServeCreate):
    repo: str = Field(pattern=REPO_NAME)
    sha: str = Field(pattern=r"^[0-9a-f]{40}$")


def serve_router(mgr: ServeManager | None, dependencies: list) -> APIRouter:
    """``mgr`` None: recipes are off in the console configuration, and every route answers 403."""

    def on() -> ServeManager:
        if mgr is None:
            raise ServeError(
                403,
                Problem(
                    message="Recipes are turned off on this console",
                    cause="`recipes = false` in the console configuration",
                    fix="Set `recipes = true` in /etc/sparkline/console.toml and restart the console. It "
                    "then asks GitHub and Hugging Face about the recipes of `recipe_owner`",
                ),
            )
        return mgr

    # As a dependency too, after sign-in: the refusal comes before any validation of the request.
    r = APIRouter(prefix="/api/v1", dependencies=[*dependencies, Depends(on)])

    @r.get("/recipes")
    async def recipes(refresh: bool = False) -> RecipesView:
        return await on().catalog.view(refresh)

    @r.get("/recipes/{repo}/preflight")
    async def preflight(repo: RepoName) -> Preflight:
        return await on().preflight(repo)

    @r.get("/serves")
    async def serves() -> list[Serve]:
        return on().list()

    @r.post("/serves", status_code=201)
    async def create(body: ServeCreateBody) -> Serve:
        return await on().create(body)

    @r.post("/serves/{serve_id}/stop", status_code=202)
    async def stop(serve_id: ServeId) -> Serve:
        return await on().stop(serve_id)

    return r
