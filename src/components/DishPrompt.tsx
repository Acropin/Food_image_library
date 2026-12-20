import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

export function DishPrompt({ prompt }: { prompt: string }) {
  const text = useRef<HTMLParagraphElement>(null);
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');

  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('ready'), 2500);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
      setStatus('copied');
    } catch {
      if (!text.current) return;
      window.getSelection()?.selectAllChildren(text.current);
      setStatus('manual');
    }
  }

  return (
    <div className="rounded-xl border border-sky-900/70 bg-sky-950/30 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-xs font-semibold text-sky-300">ChatGPT image prompt</span>
        <button type="button" onClick={copy}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold text-sky-200 hover:bg-sky-900/60 focus-visible:outline-sky-400">
          {status === 'copied' ? <Check size={15} /> : <Copy size={15} />}
          <span aria-live="polite">{status === 'copied' ? 'Copied!' : 'Copy prompt'}</span>
        </button>
      </div>
      <p ref={text} className="select-all break-words text-xs leading-relaxed text-slate-200">{prompt}</p>
      {status === 'manual' && (
        <p role="status" className="mt-1 text-xs text-sky-300">Select the prompt and choose Copy, then paste it into ChatGPT.</p>
      )}
    </div>
  );
}
