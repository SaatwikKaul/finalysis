# Finalysis

Conversation-first, multi-agent equity research copilot. A learning project for the [Vercel AI SDK](https://ai-sdk.dev) v7.

Users ask questions like _"Why did NVDA fall this month?"_ or _"Compare NVDA and AMD margins."_ A **Research Manager** agent decides which specialists (Market, Fundamentals, News) to delegate to, they gather evidence into a shared sandbox filesystem, and the manager synthesises a grounded answer.

Not financial advice. Not a Bloomberg replacement. The point is to learn agents, subagents, tools, streaming, sandboxed execution, and filesystem-as-memory context engineering — not to ship a product.

## Architecture

```
Browser (useChat)
      │
      ▼
Next.js /api/chat
      │
      ▼
Research Manager (ToolLoopAgent)
      ├── researchMarket        ─┐
      ├── researchFundamentals  ─┤─▶ subagents run their own tool loops
      └── researchNews          ─┘
                                  │
                                  ▼
                        Host tools (yfinance, Tavily)
                                  │  writeTo
                                  ▼
                        Docker sandbox `/workspace`
                          bash, readFile, writeFile,
                          runPython, grep, listDir
```

- **Two tool classes**: *host tools* (network, API keys) and *sandbox tools* (no network, no keys, everything runs inside a caged Docker container).
- **Filesystem as memory**: agents write research to `/workspace/qNNN-*/` files; other agents read selectively via `grep` / `readFile` instead of stuffing everything into the LLM context.
- **Provider routing** via a local [LiteLLM](https://github.com/BerriAI/litellm) proxy so swapping models is a yaml edit, not a code change.

See [`PLAN.md`](./PLAN.md) for the full architecture and 12-phase build plan and [`DECISIONS.md`](./DECISIONS.md) for the running log of design decisions.

## Tech stack

| Layer | Choice |
|---|---|
| Runtime | Node 22+ |
| Framework | Next.js 15 (App Router) |
| Language | TypeScript (strict) |
| AI SDK | `ai@7`, `@ai-sdk/openai-compatible`, `@ai-sdk/react`, `@ai-sdk/devtools` |
| Model routing | LiteLLM proxy on `localhost:4000` → DeepSeek by default |
| Sandbox | Docker via `dockerode` (Phase 4+) |
| Data | `yfinance` (Python subprocess), Tavily web search |
| Validation | Zod v4 |

## Prerequisites

- Node 22+
- pnpm 11+
- Python 3.10+ (for the LiteLLM proxy)
- Docker Desktop or OrbStack (Phase 4+)
- [DeepSeek API key](https://platform.deepseek.com/api_keys)

## Setup

```bash
pnpm install
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt

cp .env.example .env.local
# edit .env.local, set DEEPSEEK_API_KEY and LITELLM_MASTER_KEY
```

## Run

Three processes, in three terminals:

```bash
# 1. LiteLLM proxy (port 4000)
pnpm proxy

# 2. Next.js dev server (port 3000)
pnpm dev

# 3. Optional: AI SDK DevTools viewer (port 4983)
pnpm devtools
```

Then open `http://localhost:3000`.

## Repo layout

```
src/
├── app/
│   ├── api/chat/route.ts     # streams manager agent
│   └── page.tsx               # chat UI
└── lib/
    ├── env.ts                 # zod env validation
    ├── provider.ts            # LiteLLM client + model helpers
    └── telemetry.ts           # AI SDK DevTools registration
litellm/
└── config.yaml                # provider routing (edit here to swap models)
PLAN.md                        # architecture + 12-phase build plan
DECISIONS.md                   # locked design decisions (grill-me log)
VERSIONS.md                    # installed package versions
requirements.txt               # Python deps (LiteLLM)
```

## Status

Phase 0 (bootstrap) complete. Phase 1 (`useChat` + conversation) next. Phases listed in [`PLAN.md`](./PLAN.md#12-phased-implementation).

## License

[MIT](./LICENSE)
