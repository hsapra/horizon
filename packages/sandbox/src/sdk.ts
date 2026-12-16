import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Zero-dependency Python 3 Code-Mode SDK mounted read-only at /horizon-sdk/horizon_rpc.py.
 * Talks exclusively over the mounted Unix domain socket with thread-safe single-flight 401 refresh.
 */
export const PYTHON_CODE_MODE_SDK = `from __future__ import annotations

import http.client
import json
import os
import socket
import threading


class ProxyError(RuntimeError):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(f"[{status} {code}] {message}")
        self.status = status
        self.code = code


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str, timeout: float = 30.0):
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


_lock = threading.Lock()
_access_token = os.environ.get("HORIZON_ACCESS_TOKEN", "")
_refresh_token = os.environ.get("HORIZON_REFRESH_TOKEN", "")
_proxy_url = os.environ.get("HORIZON_PROXY_URL", "")
_socket_path = os.environ.get("HORIZON_PROXY_SOCKET", "/run/horizon/proxy.sock")


def _open_conn() -> http.client.HTTPConnection:
    if _proxy_url.startswith("http://"):
        host_port = _proxy_url[len("http://"):].split("/", 1)[0]
        host, _, port = host_port.partition(":")
        return http.client.HTTPConnection(host, int(port or 80), timeout=60.0)
    return _UnixHTTPConnection(_socket_path, timeout=60.0)


def _request(method: str, path: str, payload: dict | None, token: str | None) -> tuple[int, dict]:
    headers: dict[str, str] = {}
    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Content-Length"] = str(len(body))
    if token:
        headers["Authorization"] = f"Bearer {token}"
    conn = _open_conn()
    try:
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        data = json.loads(raw) if raw else {}
        return resp.status, data
    finally:
        conn.close()


def _post(path: str, payload: dict, token: str | None) -> tuple[int, dict]:
    return _request("POST", path, payload, token)


def _refresh_single_flight(failed_token: str) -> str:
    global _access_token
    with _lock:
        if _access_token != failed_token:
            return _access_token
        status, data = _post("/v1/runtime/refresh-token", {"refreshToken": _refresh_token}, None)
        if status != 200 or "accessToken" not in data:
            raise ProxyError(status, data.get("error", "refresh_failed"), data.get("message", "Refresh failed"))
        _access_token = data["accessToken"]
        return _access_token


def _authed(path: str, payload: dict | None, method: str = "POST") -> dict:
    token_used = _access_token
    status, data = _request(method, path, payload, token_used)
    if status == 401:
        fresh = _refresh_single_flight(token_used)
        status, data = _request(method, path, payload, fresh)
    if 200 <= status < 300:
        return data
    raise ProxyError(status, data.get("error", "proxy_error"), data.get("message", f"HTTP {status}"))


def list_tools() -> list[dict]:
    """List connector & MCP tools granted to this sandbox run's capability token."""
    data = _authed("/v1/rpc/tools", None, method="GET")
    tools = data.get("tools")
    return tools if isinstance(tools, list) else []


def call(tool: str, args: dict | None = None) -> dict:
    """Invoke a host-proxied connector or MCP tool with zero raw credentials in the sandbox."""
    return _authed("/v1/rpc/call", {"tool": tool, "args": args or {}})


def chat(model: str, messages: list[dict], estimated_max_cost_usd: float) -> dict:
    return _authed(
        "/v1/llm/chat",
        {
            "model": model,
            "messages": messages,
            "estimatedMaxCostUsd": estimated_max_cost_usd,
        },
    )
`;

export function writePythonSdk(sdkDir: string): string {
  mkdirSync(sdkDir, { recursive: true });
  const target = join(sdkDir, "horizon_rpc.py");
  writeFileSync(target, PYTHON_CODE_MODE_SDK, "utf8");
  return target;
}
