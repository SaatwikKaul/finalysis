# Finalysis — AI Equity Research Copilot

**Project goal**: Learn Vercel AI SDK (Core, UI, agents, subagents, tools, sandbox, context engineering) by building a conversation-first, multi-agent stock research assistant. Not a Bloomberg replacement. Not financial advice.

---

## 1. Product Shape

Conversation-first chat UI. The **Research Manager** agent is user-facing and holds the conversation. It answers small talk, definitions, and meta questions directly with no delegation. It delegates to specialist subagents **only when the question requires evidence gathering** (market data, fundamentals, or news).

Example turns:

| User | Manager behavior |
|---|---|
| "Hi" / "What can you do?" | Text reply, no delegation |
| "What is a P/E ratio?" | Text reply, no delegation |
| "Why did NVDA fall this month?" | Delegate to Market + News (maybe Fundamentals) |
| "Just tell me the price move" | Delegate to Market only |
| "Compare NVDA and AMD margins" | Delegate to Fundamentals only |
| "Follow up: what about their guidance?" | Reuse prior session artifacts, may delegate again |

The manager decides scope per turn. Cross-message state persists in the sandbox `/workspace`, so follow-ups reuse prior research instead of re-fetching.

---

## 2. Mental Model

```
Vercel AI SDK
├── AI SDK Core        generateText, streamText, structured output, tools, provider abstraction
├── Agent Layer        ToolLoopAgent, tools, subagents, loop control, tool approvals
└── AI SDK UI          useChat, streaming, tool states, generative UI
```

Positioning vs alternatives:
- **Vercel AI SDK**: build AI-powered TypeScript applications. Chosen.
- **LangGraph**: stateful workflow graphs. Only pull in if orchestration outgrows plain TS.
- **CrewAI**: role-based agent teams. Not needed here.

---

## 3. Tech Stack (locked)

| Layer | Choice | Reason |
|---|---|---|
| Runtime | Node 22+ (ESM-only) | AI SDK v7 requirement |
| Framework | Next.js 15 App Router (persistent `nodejs` runtime, not serverless/edge) | Long-lived Docker containers + in-memory sessions |
| Language | TypeScript strict | Type-safe tool schemas |
| Package mgr | pnpm | Fast, disk-efficient |
| AI SDK | `ai` v7 + `@ai-sdk/react` (useChat) + `@ai-sdk/openai-compatible` | Core + UI + provider client for LiteLLM proxy |
| Model routing | **LiteLLM proxy (self-hosted, OpenAI-compatible) on `localhost:4000`** routing to DeepSeek by default. All agents point at the proxy via `createOpenAICompatible`. `@ai-sdk/deepseek` direct kept as **escape hatch** for tool-heavy agents if LiteLLM ↔ DeepSeek tool-call bugs bite. | Cost = free (pay providers direct), self-hosted, single config file, provider swap by editing yaml |
| Schemas | Zod v4 (v3 compatible) | AI SDK tool input schemas |
| Docker SDK | dockerode | Typed API, streaming exec, putArchive/getArchive |
| Python (host) | `execa` spawning `python3` scripts | For yfinance |
| Web search | `@tavily/core` | LLM-native results |
| HTML fetch | `undici` + `cheerio` | For article extraction |
| UI | `@ai-sdk/react` `useChat` + Tailwind + shadcn/ui | Fast, streaming tool parts |
| DevTools | `@ai-sdk/devtools` (local dev only) | Inspect requests, responses, tool calls, token usage, multi-step runs — critical for multi-agent + subagent debugging |
| Env | `dotenv` + zod validation at boot | Fail fast on missing keys |
| Lint/format | Biome | Single fast tool |

**Explicitly out of V1**: database, auth, Redis, queues, observability platform, persistent user accounts. In-memory session map only.

### DeepSeek tradeoffs to accept

- **Tool-call reliability** lower than Claude/GPT. Mitigated by running the Manager (orchestration-critical) through AI Gateway on a stronger model; subagents stay on DeepSeek. Still budget for validation/retries on subagent tool calls.
- **No prompt caching**. Keep `instructions` tight.
- **Data residency**: DeepSeek API is hosted in China. If concerning, route sensitive traffic via AI Gateway or Fireworks / Together / OpenRouter using `@ai-sdk/openai-compatible`.
- **Streaming tool parts** work but polish is behind Anthropic. UI phase may need extra handling.

### LiteLLM proxy usage

```ts
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { streamText } from 'ai';

const litellm = createOpenAICompatible({
  name: 'litellm',
  baseURL: process.env.LITELLM_BASE_URL!,   // http://localhost:4000/v1
  apiKey:  process.env.LITELLM_MASTER_KEY!, // sk-...
});

const result = streamText({
  model: litellm('deepseek-chat'),   // matches `model_name` in litellm/config.yaml
  prompt: 'hello',
});
```

Auth: `LITELLM_MASTER_KEY` (any `sk-...` string) sent as `Authorization: Bearer`. Provider swap = edit `litellm/config.yaml` and restart proxy — no code change. Admin UI at `http://localhost:4000/ui` shows spend + latency + logs.

**Known risk**: LiteLLM ↔ DeepSeek tool-call pipeline has open bugs (multi-tool parse fails, empty content field in `tool_calls`, `reasoning_content` stripping on reasoner). If they bite at Phase 7+, flip `USE_DIRECT_DEEPSEEK=1` to bypass the proxy for agent calls via `@ai-sdk/deepseek` direct.

---

## 4. System Architecture

```
┌───────────────────────────────────────────────────────────────┐
│ Browser                                                        │
│   React + useChat → renders messages + tool-call UI parts      │
└──────────────────────────┬────────────────────────────────────┘
                           │ SSE stream
┌──────────────────────────▼────────────────────────────────────┐
│ Next.js /api/chat route                                        │
│   1. Get/create session → SandboxManager.getOrCreate(id)       │
│   2. Run Manager Agent (ToolLoopAgent)                         │
│   3. Stream toolCalls + text back                              │
└─────────┬──────────────────────────────────┬──────────────────┘
          │                                  │
          ▼                                  ▼
┌─────────────────────┐         ┌────────────────────────────┐
│ Host Tools          │         │ SandboxManager             │
│  webSearch (Tavily) │         │  Map<sessionId, Container> │
│  getPrices (yf)     │         │  spawn/exec/kill/gc        │
│  getFundamentals    │         └──────────┬─────────────────┘
│  fetchArticle       │                    │ dockerode
│  (all can writeTo   │                    ▼
│   sandbox via cp)   │         ┌────────────────────────────┐
└─────────┬───────────┘         │ Docker container            │
          │                     │  finalysis-sandbox:latest   │
          │  docker cp          │  --network none             │
          └────────────────────▶│  /workspace (named volume)  │
                                 │  python + node + rg + jq    │
                                 └────────────────────────────┘
```

> **Deployment constraint**: this runs as a long-lived Node process (local `next dev` or a self-hosted Next server), not Vercel serverless/edge. Docker containers and the in-memory session map require a persistent host. `/api/chat` and `/api/session` must set `export const runtime = 'nodejs'`.

---

## 5. Tool Categories

Two clean classes, never mixed:

| Category | Runs in | API keys? | Network? | Examples |
|---|---|---|---|---|
| **Host tools** | Node backend | Yes | Yes | `webSearch`, `getPrices`, `getFundamentals`, `fetchArticle` |
| **Sandbox tools** | Docker container | No | No (`--network none`) | `bash`, `readFile`, `writeFile`, `listDir`, `grep`, `runPython` |

**Design rules**
- Fetches external data or hits API → host tool.
- Reads / writes / executes on workspace → sandbox tool.
- LLM never sees API keys. Sandbox never sees internet.
- **yfinance runs on the host only** (via `execa python3`). Sandbox Python is *compute-only* (pandas/numpy/matplotlib on already-fetched CSVs) — it has no network, so it can never fetch anyway.

### The `writeTo` pattern (context engineering)

Host tools that return bulk data (`getPrices`, `webSearch`) accept a `writeTo: string` argument. The tool fetches, `docker cp`s the payload to `writeTo` inside the sandbox, and returns only `{ path, rows, preview }` to the agent.

Effect: agent context stays lean. Full 30-day OHLCV or 20 news articles live on the sandbox filesystem. Agent uses `grep` / `readFile` / `sed` to pull only what it needs.

---

## 6. Sandbox Design

**Docker container per session**, long-lived across messages.

```
docker run -d \
  --name sess-<id> \
  --read-only \
  --tmpfs /tmp \
  -v sess-<id>-workspace:/workspace \
  --network none \
  --memory 512m --cpus 1 \
  --pids-limit 128 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  -u 1000:1000 \
  finalysis-sandbox:latest sleep infinity
```

**Image**: `finalysis-sandbox:latest`
- Base: `python:3.12-slim`
- Preinstalled: `pandas`, `numpy`, `matplotlib` (compute only), `nodejs`, `git`, `ripgrep`, `jq`, `curl`
- Note: `yfinance` is **not** in the image — it needs network and runs on the host.
- Build once, reuse. Cold start ~200 ms.

**Cross-message persistence**

Chosen: persist `/workspace` across all messages in a session. Enables follow-ups to reuse prior work.

Workspace layout:

```
/workspace/
├── q001-nvda-drop/
│   ├── task.md
│   ├── research/  data/  analysis/  final/
├── q002-amd-compare/
│   └── ...
└── shared/data/                # cached across questions
    ├── NVDA-prices-1mo.csv
    └── NVDA-financials.json
```

**Cache policy**
- Prices: refetch if file mtime > 1 hour old.
- Fundamentals: refetch if > 1 day.
- News: never cache.

**Session lifecycle**
- Spawn container on first message.
- Reuse on subsequent messages.
- Idle timeout 30 min → kill + remove volume.
- Explicit "new session" button → kill + remove volume.
- Process exit hook → cleanup.

---

## 7. Agents

Each agent = `ToolLoopAgent` with own model, `instructions`, tool set, and stop condition.

> **Verify model IDs before wiring**: model strings below (`deepseek-chat`, `deepseek-reasoner`) come from `litellm/config.yaml` (`model_name` entries). Confirm the proxy is up + models are live with `curl -s http://localhost:4000/v1/models -H "Authorization: Bearer $LITELLM_MASTER_KEY" | jq -r '.data[].id'` before Phase 1.

### Research Manager
- **Model**: AI Gateway — strong model (`anthropic/claude-sonnet-4-5` or similar), since orchestration correctness matters most.
- **Role**: User-facing. Converse, decide when to delegate, synthesize.
- **Tools**: `researchMarket`, `researchFundamentals`, `researchNews`, `nextQuestionDir`, `readFile`, `listDir`, `grep`
- **Owns**: `/workspace/qNNN-*/task.md`, `/workspace/qNNN-*/final/report.md`
- **Stop**: written report OR answered directly with no delegation
- **Prompt shape**:
  ```
  You are an equity research assistant. Converse naturally.
  Only delegate to specialists when the user's question needs evidence
  (prices, fundamentals, news). For small talk, definitions, or
  meta questions, answer directly.

  When delegating:
  1. Call nextQuestionDir() to create and get /workspace/qNNN-<slug>/
  2. Check listDir /workspace/ for relevant prior work
  3. Check shared/data/ before delegating fresh fetches
  4. Write plan to qNNN/task.md
  5. Delegate. Subagents write to qNNN/ and shared/data/
  6. Synthesize → qNNN/final/report.md
  7. Reply with concise answer citing files
  ```

The `nextQuestionDir` host tool (not the LLM) assigns and creates the next `qNNN` directory by counting existing ones, preventing collisions across turns.

### Market Agent
- **Model**: `deepseek-chat`
- **Role**: Price / volume / return analysis
- **Tools**: `getPrices(ticker, range, writeTo)`, `bash`, `runPython`, `readFile`, `writeFile`, `grep`
- **Owns**: `data/{ticker}-prices.csv`, `analysis/market-stats.json`, `research/market.md`
- **Flow**: `getPrices` → `runPython` (returns, volatility, drawdown, MA) → `writeFile market.md`
- **Returns**: `{ summary: "...", file: "research/market.md" }`

### Fundamentals Agent
- **Model**: `deepseek-chat`
- **Role**: Financial statement + valuation analysis
- **Tools**: `getFundamentals(ticker, writeTo)`, `runPython`, `readFile`, `writeFile`, `grep`
- **Owns**: `data/{ticker}-financials.json`, `research/fundamentals.md`
- **Returns**: Zod-validated summary object + file path

### News Agent
- **Model**: `deepseek-chat`
- **Role**: Catalyst identification, event grounding
- **Tools**: `webSearch(query, writeTo)`, `fetchArticle(url, writeTo)`, `bash`, `grep`, `readFile`, `writeFile`
- **Owns**: `data/news-*.json`, `data/articles/`, `research/news.md`
- **Flow**: search → dump raw JSON → grep/read selectively → fetch top articles → write summary

### Critic Agent — Phase 11
- **Model**: `deepseek-reasoner` (single call, no tools)
- **Reads**: `qNNN/final/report.md` + all `qNNN/research/*.md`
- **Writes**: `qNNN/analysis/critique.md`
- Manager reads critique, revises report, replies.

---

## 8. Subagent Wiring

Manager sees each specialist as a tool.

> **Verify before writing**: the snippet below reflects the AI SDK v7 pattern as understood at planning time. Before implementing, grep `node_modules/ai/docs/` and `node_modules/ai/src/agent/` for the current `ToolLoopAgent`, `tool()`, `runtimeContext`, `toolsContext`, and `contextSchema` signatures. Update this snippet if the API has drifted.

```ts
tool({
  name: "researchMarket",
  description: "Delegate market/price analysis to specialist agent",
  inputSchema: z.object({
    ticker: z.string(),
    focus: z.string().describe("what specifically to analyze"),
  }),
  execute: async ({ ticker, focus }, { context }) => {
    return await marketAgent.generate({
      prompt: `Analyze ${ticker}. Focus: ${focus}`,
      runtimeContext: { questionDir: context.questionDir },
      toolsContext: {
        getPrices:   { sandboxSessionId: context.sandboxSessionId },
        bash:        { sandboxSessionId: context.sandboxSessionId },
        runPython:   { sandboxSessionId: context.sandboxSessionId },
        readFile:    { sandboxSessionId: context.sandboxSessionId },
        writeFile:   { sandboxSessionId: context.sandboxSessionId },
        grep:        { sandboxSessionId: context.sandboxSessionId },
      },
    });
  },
});
```

**How subagents share the sandbox**: the manager's sandbox tools are bound to the current session's container. When delegating, pass `sandboxSessionId` through `toolsContext`, and each sandbox tool declares it via `contextSchema` (`z.object({ sandboxSessionId: z.string() })`) and resolves the container in `execute`. Shared orchestration state (`questionDir`) flows through `runtimeContext`. This is the v7 pattern that replaces the old `{ context }` blob.

Subagent runs its full tool loop internally, writes files, returns compact result. Manager never sees intermediate subagent tool calls → major context saving.

---

## 9. Data Flow Example

User: *"Why has NVDA fallen 12% this month?"*

```
Manager
  ├─ nextQuestionDir() → /workspace/q001-nvda-drop/
  ├─ writeFile task.md (plan)
  ├─ researchMarket({ticker:"NVDA", focus:"1mo return + vol"})
  │     └─ Market Agent
  │           ├─ getPrices("NVDA","1mo",writeTo="shared/data/NVDA-prices-1mo.csv")
  │           ├─ runPython("compute stats → analysis/market-stats.json")
  │           ├─ writeFile("q001-nvda-drop/research/market.md")
  │           └─ return { summary, file }
  ├─ researchNews({ticker:"NVDA", window:"30d"})
  │     └─ News Agent
  │           ├─ webSearch(..., writeTo="data/news-nvda.json")
  │           ├─ grep top hits
  │           ├─ fetchArticle × 5
  │           ├─ writeFile("research/news.md")
  │           └─ return { summary, file }
  ├─ grep "revenue|margin|guidance" q001-nvda-drop/research/
  ├─ readFile chunks as needed
  ├─ writeFile q001-nvda-drop/final/report.md
  └─ stream final answer to user
```

---

## 10. Folder Structure

```
finalysis/
├── app/
│   ├── api/chat/route.ts        # streams manager agent
│   ├── api/session/route.ts     # reset/kill session
│   └── page.tsx                  # useChat UI
├── lib/
│   ├── agents/
│   │   ├── manager.ts
│   │   ├── market.ts
│   │   ├── fundamentals.ts
│   │   └── news.ts
│   ├── tools/
│   │   ├── sandbox/             # bash, readFile, writeFile, listDir, grep, runPython
│   │   ├── finance/             # getPrices, getFundamentals (yfinance wrappers)
│   │   ├── search/              # webSearch (tavily), fetchArticle
│   │   └── shared/              # writeToSandbox helper, nextQuestionDir
│   ├── sandbox/
│   │   ├── manager.ts           # SandboxManager singleton
│   │   └── docker.ts            # spawn/exec/kill helpers via dockerode
│   ├── provider.ts              # gateway (manager) + deepseek (subagents) + escape hatch
│   └── env.ts                   # zod env validation
├── docker/
│   └── sandbox/Dockerfile       # finalysis-sandbox image
├── scripts/
│   ├── fetch-prices.py          # yfinance
│   └── fetch-fundamentals.py    # yfinance
├── .agents/skills/ai-sdk/       # installed Vercel AI SDK docs skill
├── PLAN.md                      # this file
└── package.json
```

---

## 11. UI Design

Conversation-first. Left = chat. Right = live workspace tree + expandable agent activity.

```
┌──────────────────────────────────────────────────────────────────┐
│ Finalysis                                        [ new session ] │
├──────────────────────────────┬───────────────────────────────────┤
│ Chat                         │ Workspace                          │
│                              │                                    │
│ You: Why did NVDA fall?      │ /workspace                         │
│                              │ ├── q001-nvda-drop/                │
│ AI: Researching...           │ │   ├── task.md                    │
│                              │ │   ├── research/                  │
│  ✓ researchMarket            │ │   │   ├── market.md ✓            │
│    NVDA -11.8% vs SPX -2.1%  │ │   │   └── news.md ⟳              │
│  ⟳ researchNews (12 hits)    │ │   ├── data/                      │
│                              │ │   └── final/                     │
│  ...                         │ └── shared/data/                   │
│                              │     └── NVDA-prices-1mo.csv        │
│ Draft appearing:             │                                    │
│ Nvidia's decline appears...  │                                    │
│                              │                                    │
├──────────────────────────────┴───────────────────────────────────┤
│ [ ask a follow-up... ]                                            │
└──────────────────────────────────────────────────────────────────┘
```

Elements:
- Chat stream via `useChat`
- Tool-call parts rendered as expandable cards with status (running / done / error)
- Subagent invocations shown as **black-box cards** (the `researchMarket`/`researchNews` tool call + returned summary), not inner tool calls — subagent internals are deliberately hidden from the manager for context isolation
- Subagent *progress* surfaces through the Workspace panel (files appear as subagents write them) rather than through nested streams
- Workspace panel polls session FS via `/api/session/tree`
- "New session" button hits `/api/session` DELETE

> **Why not stream subagent internals?** §8 isolates subagents from the manager for context savings. Streaming their inner tool loops back up would require a parallel channel and re-introduce the context/UI coupling. The workspace tree gives equivalent "what's happening" signal for free in V1. Revisit if it feels necessary later.

---

## 12. Phased Implementation

Each phase has an acceptance check that must pass before moving on.

| # | Phase | Est | Acceptance |
|---|---|---|---|
| 0 | Bootstrap (Next.js + TS + Tailwind + env validation + hello `streamText` on `ai` v7, Node 22+, install `@ai-sdk/devtools`, install LiteLLM proxy in `./.venv`, `litellm/config.yaml`) | 2-3h | Browser shows streaming text via LiteLLM → DeepSeek; installed `ai` version matches `npm view ai version` within one minor and is recorded in `VERSIONS.md`; DevTools panel mounted and shows the `streamText` call; `pnpm proxy` starts LiteLLM on `localhost:4000` |
| 1 | Chat baseline (`useChat` from `@ai-sdk/react`, LiteLLM wired via `@ai-sdk/openai-compatible`, model IDs verified via `/v1/models` on the proxy) | 1h | Multi-turn conversation; DevTools shows manager request/response; LiteLLM admin UI shows the requests + spend |
| 2 | First host tool (`webSearch` via Tavily, inline results) | 2h | "Latest NVDA news" → tool call visible, results in reply |
| 3 | yfinance host tool (`getPrices` via `execa python3`) | 2h | "NVDA last month return" correct |
| 4 | Docker sandbox base (Dockerfile + dockerode + SandboxManager + hardened flags) | 3-4h | Manual: spawn, exec `echo hi`, kill |
| 5 | Sandbox tools (`bash`, `readFile`, `writeFile`, `listDir`, `grep`, `runPython`); verify `contextSchema` / `toolsContext` API against bundled v7 docs before wiring | 3h | Agent asked "write hello.txt then read" works; each sandbox tool resolves its container via the verified v7 context API |
| 6 | `writeTo` pattern + `writeToSandbox` helper via `docker cp` (dockerode putArchive) | 2h | `getPrices` writes CSV; agent then greps/reads |
| 7 | Market Agent standalone (own ToolLoopAgent + debug route `/api/market`) | 3h | POST `{ticker:"NVDA"}` → `research/market.md` with real analysis |
| 8 | Manager + Market delegation (`researchMarket` tool wraps agent) | 2h | User asks price question → manager delegates → answers |
| 9 | Fundamentals + News agents; `getFundamentals`, `fetchArticle` host tools | 3-4h | Full "Why did NVDA fall?" → coherent grounded answer |
| 10 | Streaming agent UI (tool parts w/ status, subagent panels, workspace tree) | 3h | User watches agents live |
| 11 | Critic Agent (`deepseek-reasoner`, reads report + evidence, writes critique) | 2h | Weak thesis flagged + tightened |
| 12 | Hardening (idle GC, error surfacing, rate limits, container resource tests) | 2-3h | 20 sessions overnight → no zombies |

**Total**: ~30-35 focused hours. ~2 weekends.

---

## 13. What This Project Teaches

- **AI SDK Core**: `generateText`, `streamText`, provider abstraction, structured output, tools
- **Agents**: `ToolLoopAgent`, instructions, tool sets, loop control, stop conditions
- **Multi-agent systems**: subagents, delegation, specialization, manager-worker, per-agent models, context isolation
- **AI SDK UI**: `useChat`, streaming, tool-call rendering, agent status, generative UI
- **Model routing**: AI Gateway multi-provider access, per-agent model selection, fallback
- **Sandbox**: isolated execution, bash, filesystem, Python data analysis
- **Context engineering**: filesystem-as-working-memory, selective retrieval via grep/find/sed, `writeTo` pattern, shared artifacts, `runtimeContext`/`toolsContext`
- **Tooling**: AI SDK DevTools (`@ai-sdk/devtools`) for local debugging
- **Later**: tool approvals, durable execution, WorkflowAgent, evaluations, observability

---

## 14. Explicitly Out of Scope for V1

- Portfolio management, screening, trading, alerts, recommendations
- SEC full-text platform, options, macro data, crypto
- User accounts, multi-user, billing
- Persistent database, vector store, RAG index
- Real-time streaming quotes
- Mobile app

---

## 15. Open Risks / To Validate

- DeepSeek tool-call reliability for *subagent* loops — manager is on a stronger gateway model; budget validation/retries on subagent tool calls anyway.
- LiteLLM proxy must be running (`pnpm proxy`) before any `/api/chat` call succeeds; add a health check + friendly error if the app can't reach `LITELLM_BASE_URL`.
- LiteLLM ↔ DeepSeek tool-call bugs (see §3 note). `USE_DIRECT_DEEPSEEK=1` escape hatch must be wired by Phase 7.
- Extra local process = extra failure surface (proxy crash, port collision on 4000).
- Any AI SDK v7 code snippets in this plan (§7, §8) were drafted at planning time; verify against `node_modules/ai/docs/` and `node_modules/ai/src/` before implementing each phase — v7 API details (esp. `runtimeContext`, `toolsContext`, `contextSchema`) may have drifted.
- yfinance stability — expect breakage; wrap in try/catch, surface clean errors so agent can retry / pivot.
- Docker Desktop on macOS adds VM overhead; container spawn ~1-2 s. Acceptable for learning.
- `docker exec` per tool call = ~50-100 ms latency each; batch where possible.
- `--read-only` + some Python libs writing to `~/.cache` — add `--tmpfs /home/user/.cache` if it bites.
- Cross-message workspace growth — no eviction policy V1. Fine for short sessions.
- AI SDK v7 is ESM-only; ensure the Next.js TS config resolves the `ai` package as ESM (standard for Next 15, but verify at Phase 0).

---

## 16. Next Step

Implement Phase 0. Confirm each acceptance check before advancing.
