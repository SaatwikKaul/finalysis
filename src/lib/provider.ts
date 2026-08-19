import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { env, requireLiteLLMKey } from './env';

let cachedLitellm: ReturnType<typeof createOpenAICompatible> | null = null;

export function litellm() {
  if (cachedLitellm) return cachedLitellm;
  const key = requireLiteLLMKey();
  cachedLitellm = createOpenAICompatible({
    name: 'litellm',
    baseURL: env().LITELLM_BASE_URL,
    apiKey: key,
  });
  return cachedLitellm;
}

export function managerModel() {
  return litellm()(env().MANAGER_MODEL);
}

export function workerModel() {
  return litellm()(env().WORKER_MODEL);
}

export function criticModel() {
  return litellm()(env().CRITIC_MODEL);
}
