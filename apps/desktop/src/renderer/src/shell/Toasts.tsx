export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
}

export function Toasts({ toasts }: { toasts: Toast[] }) {
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.kind === 'error' ? 'alert' : 'status'}
          className={`toast-in pointer-events-auto max-w-md rounded-lg border px-3.5 py-2 text-[13px] shadow-xl ${
            t.kind === 'error' ? 'border-red-500/40 bg-[#2a1416] text-red-300' : 'border-border bg-raised text-fg'
          }`}
        >
          {t.message}
        </div>
      ))}
    </div>
  );
}
