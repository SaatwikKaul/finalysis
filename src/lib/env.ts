import { z } from 'zod';

const schema = z.object({
  // LiteLLM proxy — primary path
  LITELLM_BASE_URL: z.string().url().default('http://localhost:4000/v1'),
  LITELLM_MASTER_KEY: z.string().min(1).optional(),

  // Provider keys (consumed by LiteLLM proxy, not by the app directly)
  DEEPSEEK_API_KEY: z.string().min(1).optional(),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  OPENAI_API_KEY: z.string().min(1).optional(),

  // Escape hatch: bypass LiteLLM for a given agent role by setting the direct env var
  USE_DIRECT_DEEPSEEK: z
    .enum(['0', '1'])
    .default('0')
    .transform((v) => v === '1'),

  // Phase 2+
  TAVILY_API_KEY: z.string().min(1).optional(),

  // Model routing — names must match model_name entries in litellm/config.yaml
  MANAGER_MODEL: z.string().default('deepseek-chat'),
  WORKER_MODEL: z.string().default('deepseek-chat'),
  CRITIC_MODEL: z.string().default('deepseek-reasoner'),
});

export type Env = z.infer<typeof schema>;

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(
      `Invalid environment: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
    );
  }
  cached = parsed.data;
  return cached;
}

export function requireLiteLLMKey(): string {
  const key = env().LITELLM_MASTER_KEY;
  if (!key) {
    throw new Error(
      'LITELLM_MASTER_KEY missing. Set it in .env.local. Start the proxy with `pnpm proxy` after.',
    );
  }
  return key;
}
