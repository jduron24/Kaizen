export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
  onClick?(): void;
}

const look = (t: Toast) =>
  `toast-in pointer-events-auto rounded-lg border px-3.5 py-2 text-[13px] shadow-xl ${
    t.kind === 'error' ? 'border-red-500/40 bg-[#2a1416] text-red-300' : 'border-border bg-raised text-fg'
  }`;

/** Plain messages at the bottom center; ones you can click in the bottom-right corner. */
export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss(id: number): void }) {
  return (
    <>
      <div aria-live="polite" className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2">
        {toasts
          .filter((t) => !t.onClick)
          .map((t) => (
            <div key={t.id} role={t.kind === 'error' ? 'alert' : 'status'} className={`${look(t)} max-w-md`}>
              {t.message}
            </div>
          ))}
      </div>
      <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-80 flex-col gap-2">
        {toasts
          .filter((t) => t.onClick)
          .map((t) => {
            const [title, ...rest] = t.message.split('\n');
            return (
              <button
                key={t.id}
                onClick={() => {
                  onDismiss(t.id);
                  t.onClick!();
                }}
                className={`${look(t)} text-left hover:border-accent/60`}
              >
                <span className="block truncate font-medium">{title}</span>
                {rest.length > 0 && <span className="mt-0.5 line-clamp-2 text-xs opacity-70">{rest.join(' ')}</span>}
              </button>
            );
          })}
      </div>
    </>
  );
}
