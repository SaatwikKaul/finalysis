'use client';

import { useState } from 'react';

export default function Home() {
  const [text, setText] = useState('');
  const [status, setStatus] = useState<'idle' | 'streaming' | 'done' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);

  async function handleStream() {
    setText('');
    setError(null);
    setStatus('streaming');
    try {
      const res = await fetch('/api/chat');
      if (!res.ok || !res.body) {
        const msg = await res.text().catch(() => res.statusText);
        throw new Error(msg || `HTTP ${res.status}`);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        setText((prev) => prev + decoder.decode(value, { stream: true }));
      }
      setStatus('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
    }
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col gap-6 px-6 py-16">
      <header>
        <h1 className="text-2xl font-semibold">Finalysis — Phase 0</h1>
        <p className="text-sm text-zinc-500">
          Hello streamText via AI Gateway. Verify DevTools at{' '}
          <a
            className="underline"
            href="http://localhost:4983"
            target="_blank"
            rel="noreferrer"
          >
            localhost:4983
          </a>{' '}
          after starting <code>npx @ai-sdk/devtools@latest</code>.
        </p>
      </header>

      <button
        onClick={handleStream}
        disabled={status === 'streaming'}
        className="w-fit rounded-md bg-black px-4 py-2 text-sm text-white disabled:opacity-50 dark:bg-white dark:text-black"
      >
        {status === 'streaming' ? 'Streaming…' : 'Say hello'}
      </button>

      <div className="min-h-[6rem] rounded-md border border-zinc-200 bg-zinc-50 p-4 text-sm whitespace-pre-wrap dark:border-zinc-800 dark:bg-zinc-900">
        {text || (status === 'idle' ? 'Press the button.' : ' ')}
      </div>

      {error && (
        <div className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          {error}
        </div>
      )}
    </main>
  );
}
