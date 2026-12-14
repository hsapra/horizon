# @horizon/desktop

The Horizon desktop app. It is deliberately thin: it hosts the same
`apps/workbench` UI and adds only what a browser tab cannot do.

## Run it

From the repo root:

```bash
make setup      # first time only
make desktop    # builds the Workbench, then opens the app
```

While working on the UI, run `make dev` in one terminal and `make desktop-dev`
in another. The app then loads the live dev server at `http://127.0.0.1:5173`
with hot reload.

On launch the app starts the control plane (`horizon start --port 4310`) as a
child process, using Electron's own Node runtime, and stops it when you quit.
If a control plane is already running on port 4310, the app uses that one and
leaves it alone. Closing the window keeps Horizon running in the menu bar; quit
from the menu bar item.

## Layout

| File | Role |
| :--- | :--- |
| `src/main.ts` | Main process: control plane lifecycle, window, menu bar item, IPC handlers |
| `src/preload.ts` | Sandboxed bridge exposed to the UI as `window.__HORIZON_DESKTOP__` |
| `src/bridge.ts` | The `DesktopBridge` contract shared with `apps/workbench` |
| `src/channels.ts` | IPC channel names |
| `src/summary.ts` | Menu bar counts computed from control plane state |

The window runs with context isolation, the renderer sandbox on, and no Node
integration. The UI only sees the five bridge methods.

## Contract

| Method | Purpose |
| :--- | :--- |
| `getDaemonStatus()` | Whether the control plane is running, and where |
| `startDaemon()` / `stopDaemon()` | Start or stop the control plane this app manages |
| `openExternalUrl(url)` | Open an `http(s)` link in the system browser |
| `getMenuBarSummary()` | Active crews, running tasks, items that need you, spend today |

In a normal browser `getDesktopBridge()` returns `null` and the Workbench talks
to the control plane over HTTP and SSE (`VITE_HORIZON_API_URL`, default
`http://127.0.0.1:4310`). No UI is duplicated between the two.

## Not yet

Packaging into a signed `.app` / installer, auto-update, a menu bar icon, and
installing the control plane as a `launchd` / `systemd` service that outlives
the app.
