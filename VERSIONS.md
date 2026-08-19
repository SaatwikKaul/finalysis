# Installed Versions

Snapshot taken at Phase 0 bootstrap. Update when bumping the AI SDK or provider packages.

## AI SDK

| Package | Installed | Latest at snapshot |
|---|---|---|
| `ai` | 7.0.66 | 7.0.68 |
| `@ai-sdk/openai-compatible` | 3.0.31 | 3.0.31 |
| `@ai-sdk/devtools` | 1.0.12 | 1.0.12 |
| `zod` | 4.4.3 | — |

## LiteLLM (proxy)

| Package | Installed |
|---|---|
| `litellm[proxy]` | 1.77.7 (1.97.0 breaks against current FastAPI — missing `get_flat_dependant`) |
| Python venv | `./.venv` (Python 3.12.7) |

Skill guidance: warn if installed `ai` is a **major** behind latest. Within one patch is fine; no upgrade needed at Phase 0.

## Runtime

- Node: v22.13.0
- pnpm: 11.22.0
- Next.js: 16.3.1
- React: 19.2.8

## Docker (not required until Phase 4)

- OrbStack: not running at Phase 0 snapshot. Start OrbStack (or Docker Desktop) before Phase 4.

## Verify commands

```bash
rtk proxy npm view ai version
rtk proxy npm view @ai-sdk/devtools version
node --version
pnpm --version
docker ps  # Phase 4+
```
