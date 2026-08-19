import { streamText } from 'ai';
import { managerModel } from '@/lib/provider';
import { ensureDevToolsTelemetry } from '@/lib/telemetry';

export const runtime = 'nodejs';

export async function GET() {
  ensureDevToolsTelemetry();

  const result = streamText({
    model: managerModel(),
    prompt: 'Say hello and introduce yourself as an equity research assistant in two short sentences.',
  });

  return result.toTextStreamResponse();
}
