import { isValidElement, memo, useEffect, useId, useState, type ReactElement, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

type MermaidApi = (typeof import('mermaid'))['default'];
let mermaidPromise: Promise<MermaidApi> | null = null;

/** Mermaid is large, so it loads the first time a diagram is shown. */
function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      theme: 'dark',
      securityLevel: 'strict',
      fontFamily: 'ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif',
      themeVariables: { background: '#12151a', primaryColor: '#1d222a', lineColor: '#8b93a1' },
    });
    return mermaid;
  });
  return mermaidPromise;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export const Mermaid = memo(function Mermaid({ code, className }: { code: string; className?: string }) {
  const debounced = useDebounced(code, 250);
  const baseId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [svg, setSvg] = useState('');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const id = `mmd${baseId}${Math.random().toString(36).slice(2, 8)}`;
    loadMermaid()
      .then((m) => m.render(id, debounced))
      .then(({ svg: out }) => {
        if (!alive) return;
        setSvg(out);
        setError(null);
      })
      .catch((err: unknown) => {
        document.getElementById(`d${id}`)?.remove(); // mermaid leaves an error node behind
        if (alive) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, [debounced, baseId]);

  if (error) {
    return (
      <div className="not-prose rounded-md border border-red-500/30 bg-red-500/5 p-3">
        <p className="mb-1 text-xs font-medium text-red-400">Diagram error</p>
        <pre className="whitespace-pre-wrap font-mono text-[11px] text-red-300/80">{error.split('\n').slice(0, 6).join('\n')}</pre>
      </div>
    );
  }
  return (
    <div
      className={`not-prose flex justify-center overflow-x-auto rounded-md bg-bg/60 p-4 [&_svg]:max-w-full ${className ?? ''}`}
      // Mermaid output, sanitized by mermaid itself (securityLevel: strict); the CSP blocks scripts.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
});

/** The first ```mermaid block in a markdown document. */
export function firstMermaid(markdown: string): string | null {
  return /```mermaid\s*\n([\s\S]*?)```/.exec(markdown)?.[1]?.trim() ?? null;
}

function Pre({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  if (isValidElement(child)) {
    const props = (child as ReactElement<{ className?: string; children?: ReactNode }>).props;
    if (/\blanguage-mermaid\b/.test(props.className ?? '')) {
      return <Mermaid code={String(props.children ?? '').trim()} />;
    }
  }
  return <pre>{children}</pre>;
}

export const MarkdownView = memo(function MarkdownView({ source }: { source: string }) {
  return (
    <div className="prose prose-invert prose-sm max-w-none select-text prose-headings:font-semibold prose-a:text-accent prose-code:before:content-none prose-code:after:content-none prose-pre:bg-bg prose-pre:border prose-pre:border-border">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          pre: Pre,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {source}
      </Markdown>
    </div>
  );
});
