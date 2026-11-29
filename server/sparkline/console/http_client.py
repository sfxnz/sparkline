"""Unified pooled HTTP client for console -> sparkline-agent requests.

Uses ``trust_env=False`` so environment proxies or ``.netrc`` credentials never intercept LAN
console-to-agent traffic, applies the shared bearer token header, and translates transport,
auth, and status errors into human-readable ``Problem`` payloads consistently.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import httpx
from pydantic import ValidationError

from ..common.schema import Problem
from .nodes import AuthRejected, NodeSource, classify


class AgentHttpError(Exception):
    """Failed console -> agent HTTP request, carrying the HTTP status to return and a human Problem."""

    def __init__(self, status: int, problem: Problem):
        super().__init__(problem.message)
        self.status = status
        self.problem = problem


def node_unreachable_problem(src: NodeSource) -> Problem | None:
    """Return a Problem while ``src`` is offline/error (no point waiting for an HTTP timeout), else None."""
    if src.state.status not in ("offline", "error"):
        return None
    return src.state.error or Problem(
        message=f"{src.node_id} is {src.state.status}",
        cause="The agent is not connected",
        fix="Wait for the console to reconnect, or press Retry",
    )


def agent_problem(response: httpx.Response) -> Problem | None:
    """Extract a structured ``Problem`` from an agent error JSON body, or None."""
    try:
        return Problem.model_validate(response.json()["problem"])
    except (ValueError, KeyError, TypeError, ValidationError):
        return None


class AgentHttpClient:
    """Pooled async HTTP client for all console -> agent API calls."""

    def __init__(
        self,
        agent_token: str,
        *,
        timeout: httpx.Timeout | None = None,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._token = agent_token
        self._timeout = timeout or httpx.Timeout(15.0, connect=5.0)
        self._client = client
        self._owns_client = client is None

    async def open(self) -> None:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self._timeout, trust_env=False)
            self._owns_client = True

    async def close(self) -> None:
        if self._client is not None and self._owns_client:
            await self._client.aclose()
            self._client = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(timeout=self._timeout, trust_env=False)
            self._owns_client = True
        return self._client

    async def request(
        self,
        src: NodeSource,
        method: str,
        path: str,
        *,
        params: Mapping[str, Any] | None = None,
        json: Any = None,
        timeout: httpx.Timeout | float | None = None,
    ) -> httpx.Response:
        """Send an authenticated request to ``src`` and translate transport/auth errors."""
        url = f"{src.url.rstrip('/')}{path}"
        headers = {"Authorization": f"Bearer {self._token}"}
        kwargs: dict[str, Any] = {"headers": headers}
        if params is not None:
            kwargs["params"] = params
        if json is not None:
            kwargs["json"] = json
        if timeout is not None:
            kwargs["timeout"] = timeout
        try:
            r = await self.client.request(method, url, **kwargs)
        except Exception as e:  # noqa: BLE001
            raise AgentHttpError(503, classify(e, src.node_id, src.url)[1]) from None
        if r.status_code in (401, 403):
            raise AgentHttpError(502, classify(AuthRejected(r.status_code), src.node_id, src.url)[1])
        return r

    @staticmethod
    def bad_response(node: str, what: str, r: httpx.Response) -> AgentHttpError:
        return AgentHttpError(
            502,
            agent_problem(r)
            or Problem(
                message=f"Agent on {node} could not {what}",
                cause=f"HTTP {r.status_code}: {r.text[:200]}",
                fix=f"Check `journalctl -u sparkline-agent` on {node}",
            ),
        )
