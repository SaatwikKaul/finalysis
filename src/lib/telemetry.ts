import { registerTelemetry } from 'ai';
import { DevToolsTelemetry } from '@ai-sdk/devtools';

let registered = false;

export function ensureDevToolsTelemetry(): void {
  if (registered) return;
  if (process.env.NODE_ENV === 'production') return;
  registerTelemetry(DevToolsTelemetry());
  registered = true;
}
