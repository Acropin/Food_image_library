import { useEffect, useRef, useState } from 'react';
import { fullDishPrompt } from '../lib/images/dish-prompt';
import { Check, Copy } from 'lucide-react';

export function DishPrompt({ name }: { name: string }) {
  const text = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');

  useEffect(() => {
    if (status === 'manual') {
      text.current?.focus({ preventScroll: true });
      text.current?.select();
      return;
    }
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('ready'), 2500);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    if (status === 'manual') {
      text.current?.select();
      return;
    }
    try {
      await navigator.clipboard.writeText(fullDishPrompt(name));
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }

  return (
    <div className="rounded-xl border border-sky-900/70 bg-sky-950/30 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="text-xs font-semibold text-sky-300">{status === 'manual' ? 'Copy selected text' : 'ChatGPT image prompt'}</span>
        <button type="button" onClick={copy}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold text-sky-200 hover:bg-sky-900/60 focus-visible:outline-sky-400">
          {status === 'copied' ? <Check size={15} /> : <Copy size={15} />}
          <span aria-live="polite">{status === 'copied' ? 'Copied!' : status === 'manual' ? 'Select all' : 'Copy prompt'}</span>
        </button>
      </div>
      <div className="relative text-xs leading-relaxed text-slate-200">
        <p aria-hidden={status === 'manual'} className={`line-clamp-3 break-words sm:line-clamp-2 lg:line-clamp-1 ${status === 'manual' ? 'invisible' : ''}`}>
          {name} · 960 × 960 px · Create an ultra-realistic restaurant menu photo with the whole dish centred in soft daylight…
        </p>
        {status === 'manual' && (
          <textarea ref={text} readOnly value={fullDishPrompt(name)} aria-label="Full ChatGPT prompt"
            className="absolute inset-0 h-full w-full resize-none bg-slate-950" />
        )}
      </div>
    </div>
  );
}
