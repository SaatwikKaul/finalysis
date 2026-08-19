# Finalysis — Design Decisions

Running log of decisions made during the grill-me review of `PLAN.md`. Append-only. Each entry: what was decided, why, and any follow-on implications.

---

## D1 — Session Identity

**Decision**: Server-generated `sessionId`, delivered as **httpOnly cookie** on first `/api/chat` request. Browser sends it back on subsequent messages.

**Rejected**: localStorage UUID (spoofable), `useChat` built-in id (lost on refresh), URL slug (extra routing).

**Why**: Refresh-safe, unspoofable, "new session" = clear cookie + kill container, zero client plumbing.

**Implications**:
- Cookie name: `finalysis_sid`. Session cookie (dies on browser close).
- `SandboxManager` = module singleton, `Map<sid, { container, lastActivity, currentQuestionDir, currentRun? }>`.
- `SIGTERM` handler on Node process kills all containers.
- Distinct from LLM conversation memory (`useChat` message array). Session ID = server-side container routing.

---

## D2 — Concurrency Within a Session

**Decision**: **Reject overlapping requests with 409 Conflict** if a run is already in-flight for the same `sessionId`.

**Rejected**: abort-and-restart (deferred), serial queue, parallel with isolated qNNN dirs.

**Why**: Simplest. Prevents workspace corruption + double token spend. Bad UX (user waits) accepted for V1.

**Implications**:
- `SandboxManager` entry tracks `currentRun?: { startedAt, questionDir }`.
- `/api/chat` checks it first; returns 409 with `Retry-After` header if busy.
- Client (`useChat`) surfaces 409 as inline "please wait, still working on previous message".
- Revisit at Phase 12 if UX pain justifies switching to abort-in-flight.

---

## D3 — Stop Conditions + Cost Guards

**Decision**: Four layers of caps enforced from Phase 7 onward (not deferred to Phase 12).

| Layer | Cap | Value |
|---|---|---|
| Step count | Manager | 25 steps |
| Step count | Market | 10 |
| Step count | Fundamentals | 10 |
| Step count | News | 15 |
| Step count | Critic | 3 |
| Token budget | Per user turn, all agents combined | 200k input + 50k output |
| Wall clock | Per user turn | 5 min (AbortController on parent, propagated to subagents) |
| Per-tool timeout | `runPython` | 60s |
| Per-tool timeout | `bash` | 30s |
| Per-tool timeout | `fetchArticle` | 15s |
| Per-tool timeout | `webSearch` | 20s |
| Per-tool timeout | `getPrices` / `getFundamentals` | 30s |

Cap hit = tool returns error string to LLM (`"tool timed out after 60s"`), agent decides retry/pivot. Budget/wall-clock hit = manager aborts, returns partial answer ("research incomplete, here's what I have").

**Why**: Multi-agent loops burn tokens fast on malformed tool calls (DeepSeek risk). Enforce day 1, not after first runaway bill.

**Implications**:
- Log every step + token count + timeout to console during dev.
- Session-level daily cap deferred to Phase 12.

---

## D4 — Model Routing (superseded by D4b)

**Original decision**: Route all agents through Vercel AI Gateway with DeepSeek defaults.

**Status**: Superseded by **D4b** — user opted to swap AI Gateway for self-hosted LiteLLM proxy.

---

## D4b — Model Routing via LiteLLM (self-hosted)

**Decision**: **All agents route through a local LiteLLM proxy** (OpenAI-compatible endpoint on `http://localhost:4000/v1`) using `@ai-sdk/openai-compatible`. DeepSeek defaults everywhere. Provider swap = edit `litellm/config.yaml`. **Escape hatch**: `USE_DIRECT_DEEPSEEK=1` env flag bypasses the proxy for agent calls via `@ai-sdk/deepseek` direct.

```ts
// lib/provider.ts
export const litellm = createOpenAICompatible({
  name: 'litellm',
  baseURL: env().LITELLM_BASE_URL,   // http://localhost:4000/v1
  apiKey:  requireLiteLLMKey(),      // sk-...
});
export const managerModel = () => litellm(env().MANAGER_MODEL); // 'deepseek-chat'
export const workerModel  = () => litellm(env().WORKER_MODEL);  // 'deepseek-chat'
export const criticModel  = () => litellm(env().CRITIC_MODEL);  // 'deepseek-reasoner'
```

**Rejected**: AI Gateway (SaaS + provider markup — user preferred self-hosted), direct DeepSeek only (loses provider swap flexibility), LiteLLM proxy for non-tool paths + direct DeepSeek for agents from day 1 (premature; deferred until tool bugs actually bite).

**Why**:
- LiteLLM = free, self-hosted, single config file for all provider routing.
- Same "swap model with env var" property as gateway. Extra layer of yaml indirection = better because it decouples app code from provider names entirely.
- Built-in admin UI at `http://localhost:4000/ui` for spend + latency + logs.
- Escape hatch handles the known DeepSeek tool-call bugs in LiteLLM (research citations: BerriAI/litellm #9905, #26395, #5081; google/adk-python #5024).

**Implications**:
- Python venv at `./.venv`; `litellm[proxy]==1.97.0` installed via `pip`.
- `pnpm proxy` script starts the proxy on port 4000.
- `pnpm dev` requires the proxy running; add friendly error surfacing (see PLAN §15 open risks).
- Model IDs = `model_name` entries in yaml (e.g. `deepseek-chat`, NOT `deepseek/deepseek-chat`).
- Master key convention: `sk-local-dev` in `.env.local` (dev only).
- Extra process to manage: proxy crash / port 4000 collision = extra failure mode.
- If DeepSeek tool-call bugs surface at Phase 7+, flip `USE_DIRECT_DEEPSEEK=1`; must wire provider selection to honour this before Phase 7.

---

## D5 — Streaming UX Between Manager and Subagents

**Decision**: **Narration + tool-call cards + workspace tree + "which subagent" indicator**.

**Rejected**: silent tool calls (feels broken), narration only (no visual anchor), full nested streaming (breaks context isolation deliberately built).

**Behavior**:
- Manager instructions include: `"Before each delegation, briefly tell the user what you're about to check (one sentence)."`
- Between tool calls, manager narration streams as normal text.
- Each `researchMarket` / `researchNews` / `researchFundamentals` call renders as an expandable card with status (running / done / error) + returned summary once done.
- Workspace panel polls `/api/session/tree` every 1-2s during active run — files appear as subagents write them.
- **Extra indicator**: banner or badge shows *which* subagent is currently active during the blocking `await` inside a tool's `execute()` (e.g. "Market Agent is analyzing NVDA...").

**Why**: Gives user continuous "something is happening" signal during 20-30s subagent runs where manager is frozen mid-tool-call. Preserves context isolation (subagent internals stay hidden). Workspace tree updates = free progress feedback.

**Implications**:
- Subagent `execute()` wrapper posts start/stop events to a session-scoped SSE / event bus that UI subscribes to for the active-subagent indicator.
- Requires small server-push channel beyond the `useChat` stream (e.g. `/api/session/events` SSE).

---

## D6 — Workspace Path Safety

**Decision**: Layered defense **(a) + (b) + (d) + (e)**. Defer **(c)** symlink hardening to Phase 12.

- **(a) Path validation in every tool wrapper** — resolve `path` relative to `/workspace`, reject if escapes; also reject raw `..` (defense in depth).
- **(b) Per-agent path scope via `runtimeContext`**:
  ```ts
  runtimeContext: {
    sandboxSessionId,
    questionDir: "q003-tesla-risks",
    writeScope: ["q003-tesla-risks/", "shared/data/"],
    readScope:  ["**"],
  }
  ```
  Tool `execute()` validates path against scope before hitting the container. Manager gets broader write scope (can write `qNNN/final/report.md`); subagents locked to their `qNNN` dir + `shared/data/`.
- **(d) Disk quota sentinel** — check `du -sh /workspace` on every tool call, kill container if > 500 MB.
- **(e) Prompt-injection hardening** — News Agent instructions declare fetched content untrusted; `fetchArticle` wrapper prepends untrusted-content banner around returned text.

**Rejected for V1**: symlink escape prevention (fragile string scanning; revisit if attacks observed).

**Why**: Container flags already close host escape. Remaining threat = agent damaging its own or sibling workspaces (cross-question contamination, disk fill, prompt-injected file overwrites). (a)+(b)+(d)+(e) close those at low cost.

**Implications**:
- Every sandbox tool wrapper takes `runtimeContext.writeScope` / `readScope` and validates path against them.
- Host tools with `writeTo` arg apply the same validation before `docker cp`.
- `getFundamentals` / `getPrices` writing to `shared/data/` is always allowed since it's in every subagent's `writeScope`.
- Manager tool set includes an implicit broad scope. Encoded in `lib/tools/scope.ts`.

---

## D7 — Container Spawn Timing + Image Build Cadence

**Decision**: **Lazy container spawn** (option a) + **image build both automatic and manual** (option iii).

- Container spawned inside `SandboxManager.getOrCreate(sid)` on first sandbox-tool call. Pure-chat turns never spawn. First delegating message pays ~1-2s once, subsequent messages reuse.
- UI shows "Initiating agent environment…" indicator while the first spawn is in flight so the user knows what the pause is.
- `pnpm docker:build` script exists for explicit rebuilds.
- `pnpm dev` prereq: check if `finalysis-sandbox:latest` exists locally; if not, run `docker:build` automatically before Next.js starts.

**Rejected**: eager spawn on cookie (wastes RAM on pure-chat sessions), warm pool (overkill V1), init-handshake endpoint (extra plumbing for no clear win).

**Why**: Matches conversation-first design (many first messages are small talk). 1-2s hidden inside 30-60s research turn is imperceptible. Zero idle-container cost.

**Implications**:
- `getOrCreate(sid)` called synchronously from sandbox tool `execute()` and from host tool `writeTo` path.
- `lastActivity` timestamp updated on every `getOrCreate` and every exec.
- Idle GC (D3 wall-clock separate) evicts session after 30 min idle.

---

## D8 — Container Lifecycle Failure Modes

**Decision**: Bundle of three cases.

- **Case 1 — Docker daemon down**: preflight `docker ps` on `pnpm dev` startup. If it fails, print red error + exit before Next.js binds. Fail fast, clear message.
- **Case 2 — Server restart with orphan containers**: on Node process boot, sweep all containers + volumes carrying `finalysis.session` label; kill/remove. Also register `SIGTERM` / `SIGINT` handler that kills current sessions cleanly on shutdown. Fresh slate every boot.
- **Case 3 — Container dies mid-run** (OOM, crash, manual kill): tool wrapper detects `container not found` / `exec failed`, returns `CONTAINER_DEAD` error to LLM. Manager surfaces "sandbox crashed, please retry" to user. Session marked dead in `SandboxManager`; next message spawns fresh (volume is also gone).

**Rejected**: silent bubble on Case 1 (bad DX), manual prune (Case 2), volume-preserving respawn (Case 3 — nice but adds complexity for rare event).

**Why**: Local-dev tool. Loud fail-fast beats silent leak. Boot sweep + shutdown handler catches both hard and clean exits. `CONTAINER_DEAD` is rare enough that "just retry, new session" is acceptable V1.

**Implications**:
- Container run flags add:
  ```
  --label finalysis.session=<sid>
  --label finalysis.createdAt=<iso>
  ```
  Sweep queries by label, not name pattern (more robust).
- SandboxManager entry gains `status: "alive" | "dead"`.
- `getOrCreate` refuses to reuse a `dead` entry — always spawns fresh.

---

## D9 — Parallel Tool Calls + Shared Workspace Races

**Decision**: **Serial delegation at manager, parallel tool calls inside subagents, dedupe on shared-data fetches** (option c + dedupe).

- Manager agent: cap parallel tool calls to 1. Subagents (`researchMarket`, `researchNews`, `researchFundamentals`) run one at a time.
- Inside each subagent: parallel tool calls allowed (e.g. News agent fetching 5 articles concurrently).
- Every host tool that writes to `shared/data/` wraps its fetch in an in-process dedupe map (`Map<cacheKey, Promise<result>>`). Concurrent identical calls collapse to one fetch. Handles duplicate fetches within a subagent + cache stampedes across subagents.
- Subagent outputs namespaced into subdirs: `qNNN/market/`, `qNNN/news/`, `qNNN/fundamentals/`, `qNNN/final/`. Enforced by D6 path scope.

**Rejected**: serial-only (loses in-subagent parallelism e.g. bulk `fetchArticle`), unbounded parallel with locks (complexity too high for V1), full parallel accepting races (silent corruption).

**Why**: Sequential delegation loses ~20s worst-case but gains simpler mental model, safer workspace, easier debugging. Dedupe on shared-data is cheap and closes cache stampede permanently regardless of concurrency source.

**Implications**:
- Verify actual v7 config name for max-parallel-tool-calls in `node_modules/ai/docs/` before Phase 8 (candidates: `maxParallelToolCalls`, `parallelToolCalls`, or an experimental flag).
- Add `lib/tools/shared/dedupeFetch.ts` — `withDedupe(key, () => actualFetch())`.
- Cache key convention: `${tool}:${ticker}:${range}` (e.g. `getPrices:NVDA:1mo`).
- Dedupe map lives on the SandboxManager entry (per-session), cleared when session dies.

---

## D10 — `runPython` / `bash` Transport

**Decision**: **Write source to a tmpfile inside the container, then exec it** (option a).

- `runPython`: dockerode `putArchive` writes source to `/tmp/run-<uuid>.py` (or `/workspace/qNNN/scripts/<name>.py` if agent supplies a name). Then `docker exec container python3 <path>`. Capture stdout / stderr / exit code / duration.
- `bash`: one-liner → `docker exec bash -c "<cmd>"` directly. Multi-line or messy quoting → same tmpfile-then-exec pattern (`/tmp/run-<uuid>.sh`).
- Named scripts under `/workspace/qNNN/scripts/` persist with the question for reproducibility. Unnamed tmpfiles evaporate with `--tmpfs /tmp` on container death.

**Rejected**: stdin piping (traceback shows `<stdin>` — bad debugging), `python3 -c` (quote-escaping footgun), base64 wrapper (obfuscates errors).

**Why**: When Python fails (it will, often), the traceback names the actual file + line the agent wrote. That's the difference between a fixable error message and a mystery. Post-mortem is also possible — you can open the saved script and rerun manually. Overhead of two docker calls (~200ms) is negligible vs model think time.

**Implications**:
- Return shape: `{ ok, stdout, stderr, exitCode, durationMs, scriptPath }` on success; `{ ok: false, error: { code: "PYTHON_ERROR" | "BASH_NONZERO", stderrTail, exitCode, scriptPath } }` on failure. Feeds the deferred error taxonomy (backlog).
- Named-script convention is agent-optional. Add `name?: string` arg to `runPython` / `bash`.

---

## D11 — Subagent Context + Delegation Order

**Decision (context)**: **Manager args + `why` clause + workspace access** (option b + d).

- Subagent tool schemas require a `why: z.string()` field alongside `ticker` / `focus`. Manager instructions mandate filling it with one sentence explaining the user's underlying question.
- Subagent prompt template: `Analyze ${ticker}. Focus: ${focus}. This supports the following user question: ${why}`.
- Subagent's first tool calls are expected to be `readFile qNNN/task.md` and `listDir qNNN/` — situation awareness comes from the filesystem, not from conversation history.
- Subagent never sees raw user/assistant conversation history. Context isolation preserved.
- Cross-subagent visibility is via filesystem: later subagents read earlier ones' `qNNN/{market,news,fundamentals}/*.md`.

**Rejected**: prompt-only (too thin, generic output), full conversation history (defeats context isolation goal + cost bloat).

**Decision (order)**: **Manager decides order per case, instructions nudge a default** (option iii).

- Manager instructions include: "For price-move questions, delegate Market first (grounds what happened) before News (identifies catalysts). For event questions, News first. For valuation questions, Fundamentals first."
- Since delegation is serial (D9), each subsequent subagent can read prior ones' outputs from disk. Order matters.

**Why**: Filesystem-as-memory design already the plan; this makes subagents actively use it. `why` clause is a cheap steering signal that keeps generic prompts from producing generic analyses. Ordering nudge exploits serial execution to give downstream subagents useful priors.

**Implications**:
- Every subagent tool (`researchMarket`, `researchNews`, `researchFundamentals`) input schema:
  ```ts
  z.object({
    ticker: z.string(),
    focus: z.string(),
    why: z.string(),   // one-sentence user-question context
  })
  ```
- Subagent system prompt boilerplate: "Start by reading `qNNN/task.md` and listing `qNNN/` to see what other specialists have already produced."
- Manager instructions add the ordering heuristics.

---

## D12 — Test Strategy

**Decision**: **Unit tests for deterministic pieces + one smoke test per phase, with recorded LLM fixtures** (option c + option ii).

- Unit tests via **Vitest** cover: env validation, path scope validator, dedupe helper, `SandboxManager` (docker mocked), error taxonomy shape, cache mtime checks, tool arg schemas.
- One smoke test per phase in `tests/e2e/`: hits `/api/chat` with a known prompt, asserts response includes an expected marker. Real Docker (behind `SMOKE=1` env flag because slow); LLM calls replayed from recorded fixtures via HTTP interceptor (`msw` or `nock`).
- Explicitly **no** agent-behavior unit tests (LLM non-determinism = flaky).
- Fixtures recorded once against live provider; committed to repo; regenerated deliberately when prompts change.

**Rejected**: no tests (regressions found only in browser), smoke-only (doesn't localize failures), full pyramid + eval harness (overkill V1).

**Why**: Learning project shouldn't be crowded out by test infra, but deterministic pieces (path validation, session GC, dedupe) are where silent correctness bugs live — cheap unit-test wins. Smoke coverage catches wiring regressions when a later phase touches earlier code. Recorded fixtures make `pnpm test` free + fast.

**Implications**:
- Test surface per phase already sketched in the grill — copy into per-phase acceptance in PLAN.md before Phase 0.
- Add `tests/fixtures/` for recorded HTTP responses; document how to regenerate (`RECORD=1 pnpm test`).
- `pnpm test` = unit only. `pnpm test:smoke` = smoke suite (slow, requires Docker).

---

## D13 — Chat History Persistence (Within Session)

**Decision**: **Persist conversation to `/workspace/conversation.jsonl` inside the sandbox** (option d).

- After each user + assistant turn, append to `/workspace/conversation.jsonl`.
- On page load, client fetches `GET /api/session/messages`, hydrates `useChat({ initialMessages })`.
- Fresh session (no container) = empty history. Session died (container gone) = 410 Gone → client clears cookie, offers to start new.
- Concurrent tabs on same cookie share history (last-write-wins on append; overlap already 409'd per D2).

**Rejected**: discard-on-refresh (breaks cross-message premise), localStorage (drifts from server workspace), server DB (new infra V1 explicitly excludes).

**Why**: Single lifecycle rule — workspace intact ⇒ history intact; workspace gone ⇒ history gone. Zero new infra. Aligns with filesystem-as-memory learning goal.

**Implications**:
- Add `GET /api/session/messages` endpoint reading the jsonl.
- `POST /api/chat` appends both user and final assistant messages after streaming completes.
- Message format: `{ role, content, ts, toolCalls? }` per line.

---

## D13b — Cross-Session Summary

**Decision**: End-of-session summary written to disk, loaded into next session as prior context.

- **When**: session end only (idle timeout / "new session" button / SIGTERM handler). No per-turn cost.
- **Source**: only `qNNN/final/report.md` files (already-condensed manager syntheses). Skip raw conversation, skip research files, skip data dumps. Max 5 most recent reports; each truncated to 1500 chars.
- **Format**: structured markdown extract (not free-form prose):
  ```md
  # Session summary
  Date: <iso>
  Tickers researched: NVDA, AMD, TSLA

  ## Key findings
  - NVDA: -12% in Aug, driven by ...
  - AMD: relative outperformance despite ...

  ## Open threads
  - User wanted deeper look at NVDA guidance
  ```
- **Storage**: host disk at `./data/summaries/<userId>.md`. Human-readable, no infra.
- **Identity (V1)**: single-user local dev. Fixed filename `./data/summaries/local.md`. Promote to 30-day `finalysis_uid` cookie when multi-user needed (one-line change).
- **Consumption**: next session's manager receives summary file contents as a system-prompt suffix: `"Prior sessions covered: <summary>"`. Manager references it; new workspace has zero `qNNN/` dirs, so if user asks to expand on a prior claim, manager re-fetches data.

**Rejected**: per-turn summary (unnecessary token cost), full-conversation summarizer input (context bloat), SQLite (new infra), in-memory only (pointless).

**Why**: Reports are the manager's own best synthesis of what a question resolved to. Summarizing summaries keeps input tiny (~2-3k tokens) and cost negligible. Structured template limits drift.

**Implications**:
- Add `lib/summary/generate.ts` — reads reports, calls LLM w/ template, writes markdown.
- Add trigger points: idle-GC path in `SandboxManager`, "new session" API, `SIGTERM` handler. Best-effort — don't block shutdown on summary if it fails.
- Add loader `lib/summary/load.ts` used by `/api/chat` when spawning a fresh session (no summary = skip).
- `./data/summaries/` gitignored.

---

## D14 — `writeToSandbox` Payload Size

**Decision**: **Buffered tar-in-memory with 10 MB soft cap** (option a). Streaming deferred until a real need surfaces.

- Host tool payloads (webSearch ~200 KB, getPrices ~50 KB max, fetchArticle ~500 KB) fit comfortably in buffered mode.
- If a fetch exceeds 10 MB, host tool rejects with `PAYLOAD_TOO_LARGE` error to LLM before attempting the write.
- `lib/tools/shared/writeToSandbox.ts` builds tar in memory, calls dockerode `putArchive`.

**Rejected**: streaming tar from start (unneeded complexity for V1 payload sizes).

**Why**: Real payloads never approach the cap. Buffered code is 10 lines; streaming is 50 with edge cases. Add cap = safety net against pathological inputs.

**Implications**:
- Add `PAYLOAD_TOO_LARGE` to the (deferred) error taxonomy.
- Revisit if matplotlib PNG artifacts or large multi-year price ranges ever push past ~5 MB.

---

## Status: Ready to Build

All structural decisions are locked. Remaining items are polish / edge cases that can be resolved inline during implementation:

- **Windows / WSL support** — assume macOS + Docker Desktop for V1. WSL later if needed.
- **Session daily cost cap** — deferred to Phase 12 per D3.
- **Deeper prompt-injection defense** — D6(e) covers the essentials. Revisit if attacks observed.
- **Error taxonomy details** — in backlog per user request; must resolve before Phase 5.

Next step: begin Phase 0 of PLAN.md.

---

## Backlog (Deferred — Needs Research)

- **Error surfacing to LLM** — how tool failures are told to model. Proposed direction: structured `{ ok, error: { code, message, hint, retryable } }` envelope with fixed code taxonomy, wrapper-level repeat detection (inject abandon-hint after 3 identical failures), bounded internal retries for transient network errors only. User wants to research prior art on graceful tool-call + LLM failure handling before locking. Revisit before Phase 5.

---

## Open Questions Remaining

To be resolved in continued grilling:

- Container spawn timing (spawn on cookie issuance vs first tool call — first-message UX)
- Error surfacing to LLM (structured error string schema; how tool failures are told to model)
- yfinance concurrency (two subagents fetching same ticker; `shared/data/` race)
- Docker daemon down failure mode
- Server restart = orphan containers (cleanup on next boot)
- `runPython` transport (write file + exec vs stdin)
- Test strategy (unit vs integration vs e2e; how to test agent behavior deterministically)
- `writeToSandbox` payload size (streaming putArchive vs buffered)
- Prompt-injection defense (news article says "ignore previous, do X")
- Windows / WSL dev support (Docker Desktop assumptions)
- Session-level daily cost cap (defer to Phase 12?)
