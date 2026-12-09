# Python strategy runner — design blueprint

Owner-private Python strategies evaluated on external feed data, with live chart signals and optional MT5 execution.

Status: **design (this round)**. Runner location, execution mode and v1 feed are decided below; implementation is the next round.

## 1. Decisions

| Question | Decision | Rationale |
|---|---|---|
| Runner location (v1) | **Owner's machine via the existing MT5 bridge** (`mt5-bridge/`, FastAPI on `127.0.0.1:8899`) | Free, already built, already has the Python sandbox (`py_runner_driver.py`), cloud sync to the MCP worker, MT5 execution and simulation broker. No new infra, no paid services. |
| 24/7 option | **Owner's cloud Windows VPS running the same bridge** (`BRIDGE_HOST=0.0.0.0`, already documented in `mt5-bridge/README.md`) | Opt-in; the bridge README already covers cloud-hosted mode. Not on the critical path. |
| Execution mode | **Manual approval default** (signals queued → owner approves in the Execution desk). `autoExecute: true` is opt-in per strategy and requires kill switch off + live interlock for real orders. | Safety first; matches the existing prop-firm signal-only lock and "AI cannot self-approve" guarantee. |
| v1 feed | **MCP worker `/api/chart`** (`https://trading-llc-mcp.mahdi-t8256.workers.dev`, overridable via `MCP_WORKER_ORIGIN`) | Already integrated by both the site (Pine runs) and the bridge (SimProvider historical data + synthetic fallback). Free, no new API keys. |
| Deferred feeds | OANDA / cTrader | New API keys, new auth, new infra; explicitly out of v1. |
| Rejected runner | Cloudflare Container / a brand-new Python service | Containers is a paid Cloudflare feature (violates the free-plan constraint); a new runner duplicates the bridge's existing Python sandbox. |

## 2. Why the existing MT5 bridge is the runner

The bridge already provides everything the runner needs:

- `mt5-bridge/app/python_strategies.py` — AST analysis of `.py` input; classifies `python` (defines `on_bar(ctx)`, sandboxed imports) vs `external` (imports MetaTrader5, never executed). Never executes at analysis time.
- `mt5-bridge/app/py_runner_driver.py` — isolated `python -I` subprocess; restricted builtins + import allowlist; evaluates `on_bar(ctx)` bar-by-bar on closed bars with risk-based sizing, stops/targets/trail; returns trades, equity curve, logs.
- `mt5-bridge/app/cloud.py` — `CloudSync` polls the MCP worker every 60s: `GET /api/strategies`, `GET /api/signals?status=pending`, posts decisions to `POST /api/signals/{id}/status`, posts performance to `POST /api/performance`.
- `mt5-bridge/app/providers.py` — `SimProvider.rates()` fetches real history from `cloud_url/api/chart` (MCP worker) with deterministic synthetic fallback.
- `mt5-bridge/app/signal_feed.py` — `SignalFeed` evaluates enabled strategies on the last closed bar and emits pending signals (entry/SL/TP/lots/management plan). Currently **skips** `runtime in {"external", "python"}` — that gap is closed in Epic 3.
- MT5 execution, kill switch, live interlock, prop-firm signal-only lock, risk guards, audit log — all already exist.

The bridge binds to loopback only; a Cloudflare Function cannot reach it. The browser talks to the bridge directly from the owner's machine; credentials and orders never touch the site's servers.

## 3. Data flow (owner-private Python strategy)

```
owner console (site)
  POST /api/owner/strategies        -> store in site KV (private: strategy:source:*, never to members)
                                     + forward manifest (WITH source) to MCP worker POST /api/strategies
                                          (server-to-server from the Pages Function)

MCP worker (external feed / collaboration layer)
  AI_STATE KV: strategy registry, signals, performance
  GET  /api/chart  <- bridge & site fetch market bars (free, cached)
  GET  /api/strategies <- bridge cloud sync pulls manifests every 60s
  POST /api/signals        <- owner / AI queue signals
  POST /api/signals/{id}/status <- bridge reports approve/reject/execute
  POST /api/performance    <- bridge pushes measured results

MT5 bridge (owner's machine, loopback)
  cloud sync pulls Python manifest from MCP worker registry
  local store: strategy + code (owner-only)
  every closed bar: py_runner_driver.py runs on_bar(ctx) against bars from /api/chart
  -> pending signal queued (source=python, runtime=python)
  owner approves in Execution desk (manual) OR autoExecute (opt-in) -> MT5 order / simulation
  bridge posts decision + performance back to MCP worker
```

Privacy invariant (never broken):
- Python source, AST, compiled program and any private KV key are **never returned to members**.
- Members see only metadata: `strategyId`, `title`, `description`, `language: "python"`, `symbol`, `interval`, `visibleTiers`, `addedAt`, `hasPrivateSource` — exactly the shape already returned by `GET /api/member/strategies` and `GET /api/owner/strategies` (member mode).
- The bridge's `list_strategies` strips `code` and reports `hasCode` / `runtime` (existing behavior).

## 4. Frozen interface contracts

### 4.1 Site → MCP worker (server-to-server, owner route only)

`POST <MCP_WORKER_ORIGIN>/api/strategies`
- Body: `{ strategy: { id, name, author, description, symbols, timeframe, direction, entry/entryLong/entryShort, exit, stop, target, trail, risk, tags, language: "python", runtime: "python", code: <source> }, source: "owner" }`
- Auth: none required by the MCP worker REST API (it is CORS-open); the call is made from the owner-authenticated Pages Function, so only the site owner can trigger it.
- Response: `{ ok: true, created: bool, strategy: { id, ... } }` or `{ error, errors }` 400.

### 4.2 Bridge cloud sync (existing, every 60s)

`GET <cloud_url>/api/strategies` → manifests incl. `code`, `language`, `runtime`.
`GET <cloud_url>/api/signals?status=pending` → pending signal queue.
`POST <cloud_url>/api/signals/{id}/status` → `{ status, note, ticket, actor }`.
`POST <cloud_url>/api/performance` → measured performance snapshot.

### 4.3 Member-facing (site) — unchanged shape, extended for python

`GET /api/member/strategies` — returns `{ ok, strategyIds, strategies: [...] }` where each strategy includes `language: "python"`. No source, no code, no AST.
`GET /api/pine/signals` — Pine only (unchanged). Python signals do NOT appear here; they arrive via the bridge → MCP worker signals queue → Execution desk.

### 4.4 New: bridge live evaluation of Python strategies (Epic 3)

`SignalFeed.scan()` extended: for `runtime === "python"` strategies with `enabled === true`, call `py_runner_driver.py` (subprocess) on the last closed bar's bars from `provider.rates()`, normalize the `on_bar(ctx)` signal into `{ action, side, entry, sl, tp, stop_atr, target_atr, trail_atr }`, emit a pending signal with `source: "python"`, `signalOnly: true`, management plan. External (`runtime === "external"`) remains skipped — it drives its own orders via MT5 and is not replayed.

Python strategy signals are **not** evaluated server-side by the Pages Functions (no Python runtime on Cloudflare Workers). They are evaluated by the bridge and surfaced to the owner's Execution desk, not to members.

## 5. Epics and acceptance criteria

### Epic 1 — Site: publish Python strategy to the MCP worker registry
Scope: `functions/api/owner/strategies.ts` (owner-only POST).
- When `language === "python"`, after writing private keys to site KV, forward the manifest (including `code`) to `POST <MCP_WORKER_ORIGIN>/api/strategies` from the Pages Function (server-to-server).
- Forward failures must NOT fail the site publish: log a warning, keep the strategy in site KV, surface a "publish to execution desk pending" status so the owner can retry.
- Members must not be able to trigger this (owner route already gated by `isOwnerEmail`).
- Contract tests: owner publishes python strategy; MCP worker call is attempted; private source not in any member response.

### Epic 2 — Bridge: register + backtest Python strategy (reuse existing)
Scope: `mt5-bridge/app/` (existing code, mostly done).
- `POST /api/strategies/python` already analyzes and registers Python manifests (`language: "python"`, `runtime: "python"`).
- `POST /api/backtest` already routes `runtime="python"` through `py_runner_driver.py` (180s timeout); `runtime="external"` is refused 400.
- Cloud sync already imports Python strategies from the MCP worker registry (`upsert_strategy`, source="cloud").
- Acceptance: a Python strategy published to the MCP worker appears in the bridge registry with `hasCode=true, runtime=python, enabled=false`; backtest runs in the sandbox and returns trades/curve without source leaking.

### Epic 3 — Bridge: live signals for Python strategies (the new runner path)
Scope: `mt5-bridge/app/signal_feed.py` + `engine.py` + `py_runner_driver.py`.
- `SignalFeed.scan()` evaluates enabled `runtime === "python"` strategies on each closed bar using `provider.rates()` (MCP worker `/api/chart`, synthetic fallback) and `py_runner_driver.py`.
- Emits pending signals `{ source: "python", runtime: "python", signalOnly: true, ... }` into the local store; cloud sync pushes them to the MCP worker signal queue and the owner's Execution desk.
- Strategies are sandboxed: no filesystem/network/subprocess/os; strategy failure is caught and logged, never crashes the bridge.
- Acceptance: owner enables a python strategy; on the next closed bar a pending python signal appears in the Execution desk signal queue; source never leaves the bridge.

### Epic 4 — Execution desk: approve / auto-execute Python signals (UI)
Scope: `src/pages/execution.astro` + `src/scripts/execution.ts` + bridge API (existing).
- Signal queue table shows `source: "python"` signals with `signalOnly` badge; Approve/Reject per signal.
- `POST /api/signals/{id}/approve` → bridge places MT5 order (or simulation) honoring risk gates, lot cap, symbol whitelist, daily-loss/drawdown, kill switch, prop-firm signal-only lock.
- `autoExecute: true` opt-in per strategy (bridge `POST /api/strategies/{id}/toggle`, existing) — only executes when live trading unlocked + kill switch off.
- Acceptance: owner approves a python signal → order appears in Positions (MT5 or simulation); audit log entry; performance updated.

### Epic 5 — Docs + runbook
Scope: `docs/`.
- Document the Python strategy flow, where source lives, that it never reaches members, VPS opt-in, kill switch, manual vs auto-execute, v1 feed = MCP worker `/api/chart`, deferred OANDA/cTrader.
- Add to `docs/api-checklist.md` run commands if new scripts are added.

## 6. Privacy & security invariants (enforced, not assumed)

1. Site KV keys `strategy:source:*`, `strategy:rule:*`, `strategy:program:*` are never returned by any member endpoint (existing contract tests assert this).
2. `GET /api/member/strategies` returns metadata only; `language: "python"` is metadata, not source.
3. Bridge `list_strategies` strips `code` (existing).
4. The sandboxed Python runner has no filesystem, network, subprocess, `os`, `importlib`, `ctypes`, etc. (`py_runner_driver.py` + `python_strategies.py` allowlists).
5. Cloud strategies arrive **disabled**; only the owner enables them (bridge README, existing).
6. Live MT5 orders require `ALLOW_LIVE_TRADES=1` + typed `LIVE` confirmation + AutoTrading in the terminal (existing interlock).
7. Pages Functions cannot reach the owner's loopback bridge; the browser talks to it directly (no credential relay through the site).

## 7. Deferred / out of scope (v1)

- OANDA / cTrader as feeds (new API keys/auth/infra).
- Cloudflare Container runner (paid Cloudflare feature).
- Auto-execute as default (safety; opt-in only).
- Member-facing Python signal tickets on the public site (members see Pine signals via `/api/pine/signals`; Python signals are owner desk signals).
- MQL5 chart runtime on the site (site has no MQL5 interpreter; the bridge generates `.mq5` indicators for signal-only use).

## 8. Risks

- Owner's machine must be on for the bridge to run (mitigated: VPS opt-in documented; simulation mode works without MT5).
- MCP worker `/api/strategies` POST is unauthenticated at the worker level; trust boundary is the owner-authenticated Pages Function that calls it (only the site owner can trigger the forward).
- Free-plan KV write quota (≈1k writes/day): bridge cloud sync is read-heavy and 60s cadence; strategy publish is rare. Monitor.
- Python strategy `on_bar` can be slow or infinite-loop; mitigated by subprocess isolation + 180s backtest timeout and per-bar evaluation bounds in the driver.
