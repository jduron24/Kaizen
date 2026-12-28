import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Bot, MessageSquarePlus, Pencil, Send, Sparkles, SquareTerminal, Trash2 } from 'lucide-react';
import { errorMessage, useCrumbs, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Badge, Button, EmptyState, Input, Select, Spinner, Textarea, relativeTime, useQuery } from '@kaizen/ui';
import { sharedId, type ProjectTabProps } from '@kaizen/projects/client';
import type { ProviderId } from '@kaizen/llm/types';
import type { AskContext, ChatSummary, Task } from './server';
import { mentionAt, parseMention, suggestAgent, type ChatAgent } from './mention';
import { RunList, RunView, llmApi as api, providerName } from './run';

// ── The question box ─────────────────────────────────────────────────────────

interface Suggestion {
  label: string;
  prompt: string;
  task: Task;
}

function suggestionsFor(context: AskContext | null): Suggestion[] {
  if (!context)
    return [
      { label: 'Explain the architecture', prompt: 'Explain the architecture of this project: the main parts, how they talk to each other, and where to start reading.', task: 'ask' },
      { label: 'What would you improve?', prompt: 'Look around this codebase. What are the three improvements with the best payoff, and why?', task: 'review' },
      { label: 'Teach me something', prompt: 'Pick one non-obvious pattern or technique used in this codebase and teach it to me, with an example from the code.', task: 'ask' },
    ];
  if (context.type === 'working')
    return [
      { label: 'Review my changes', prompt: 'Review my uncommitted changes. Lead with bugs and risks, then design, then nits.', task: 'review' },
      { label: 'Write a commit message', prompt: 'Write a clear conventional commit message for these changes (subject ≤ 72 chars, then a short body).', task: 'ask' },
      { label: 'What did I forget?', prompt: 'What might I have forgotten in these changes: tests, edge cases, docs, cleanup?', task: 'review' },
    ];
  if (context.type === 'commit')
    return [
      { label: 'Review this commit', prompt: 'Review this commit. Lead with bugs and risks, then design, then nits.', task: 'review' },
      { label: 'Explain it', prompt: 'Explain what this commit does and why, as if onboarding me to this code.', task: 'ask' },
      { label: 'What could break?', prompt: 'What could this commit break? Think about callers, edge cases and data.', task: 'review' },
    ];
  return [
    { label: 'Review this PR', prompt: 'Review this pull request. Lead with bugs and risks, then design, then nits. End with a verdict.', task: 'review' },
    { label: 'Summarize it', prompt: 'Summarize this pull request for a reviewer in five bullet points.', task: 'ask' },
    { label: 'Questions to ask', prompt: 'What questions should I ask the author before approving this PR?', task: 'review' },
  ];
}

type Started = { runId: string; chatId: string | null };

/** Agents that can work on this project. None if the Agents module isn't there. */
function useAgents(projectId?: string): ChatAgent[] {
  const { modules } = useShell();
  const available = Boolean(projectId) && modules.some((m) => m.id === 'agents');
  const q = useQuery(async () => (available ? ((await window.kaizen.invoke('agents', 'list')) as ChatAgent[]) : []), [available]);
  useKaizenEvents((e) => {
    if (e.type.startsWith('agent.')) q.reload();
  });
  return (q.data ?? []).filter((a) => a.projectIds.length === 0 || a.projectIds.includes(projectId!));
}

/** Unsent messages, so leaving a chat for a moment doesn't lose what you were typing. */
const drafts = new Map<string, string>();

/** The question box. Sends to `chat`, starts a new chat, or (with neither) asks a one-off question. */
export function AskComposer({
  projectId,
  agentsFrom,
  context,
  chat,
  newChat,
  onStarted,
  autoFocus,
}: {
  projectId?: string;
  /** The project whose agents can answer, if it isn't `projectId`: a worktree uses its main project's. */
  agentsFrom?: string;
  context: AskContext | null;
  chat?: ChatSummary;
  newChat?: { title: string };
  onStarted(run: Started): void;
  autoFocus?: boolean;
}) {
  const { toast } = useShell();
  const draftKey = chat?.id ?? `new:${projectId ?? ''}`;
  const [prompt, setPrompt] = useState(() => drafts.get(draftKey) ?? '');
  useEffect(() => {
    if (prompt) drafts.set(draftKey, prompt);
    else drafts.delete(draftKey);
  }, [draftKey, prompt]);
  /** A provider, `agent:<id>`, or '' for the default. */
  const [picked, setPicked] = useState('');
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [busy, setBusy] = useState(false);
  const providers = useQuery(() => api.providers(), []);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  const waiting = chat?.running ?? false;
  const connected = (providers.data ?? []).filter((p) => p.installed && p.auth.loggedIn);

  const agents = useAgents(agentsFrom ?? projectId);
  const typed = parseMention(prompt, agents);
  const pickedAgent = agents.find((a) => picked === `agent:${a.id}`) ?? null;
  const agent = typed.agent ?? pickedAgent;
  const suggested = agent ? null : suggestAgent(prompt, agents);
  const matches = mention ? agents.filter((a) => a.name.includes(mention.query)) : [];

  /** Finish the `@partial` being typed. */
  function complete(a: ChatAgent) {
    const el = ref.current;
    if (!mention || !el) return;
    const before = `${prompt.slice(0, mention.start)}@${a.name} `;
    setPrompt(before + prompt.slice(mention.start + 1 + mention.query.length).replace(/^ /, ''));
    setMention(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  }

  function pick(value: string) {
    if (typed.agent) setPrompt(typed.text.replace(`@${typed.agent.name}`, typed.agent.name)); // the menu wins over a typed @name
    setPicked(value);
  }

  async function send(raw: string, task: Task) {
    const { agent: named, text } = parseMention(raw, agents);
    const by = named ?? pickedAgent;
    if (!text.trim() || busy || waiting) return;
    setBusy(true);
    try {
      const message = { projectId, prompt: text, context: context ?? undefined, chatId: chat?.id, newChat };
      let started: Started;
      if (by) {
        const r = (await window.kaizen.invoke('agents', 'run', { ...message, id: by.id })) as Started & { provider: ProviderId; fellBack: boolean };
        if (r.fellBack) toast(`${providerName(by.engine)} wasn't available, so ${providerName(r.provider)} is running ${by.name}.`);
        started = r;
      } else {
        started = await api.ask({ ...message, task, provider: (pickedAgent ? '' : (picked as ProviderId | '')) || undefined });
      }
      setPrompt('');
      setMention(null);
      if (pickedAgent) setPicked(''); // an agent answers one message; the chat then goes back to normal
      onStarted(started);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matches.length && !e.metaKey && !e.ctrlKey) {
      const move = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
      if (move) setHighlight((h) => (h + move + matches.length) % matches.length);
      else if (e.key === 'Enter' || e.key === 'Tab') complete(matches[highlight] ?? matches[0]!);
      else if (e.key === 'Escape') setMention(null);
      else return;
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send(prompt, 'ask');
    }
  };

  if (providers.data && connected.length === 0) {
    return (
      <EmptyState icon={Bot} title="No subscription connected" action={<HubLink />}>
        Log in to Claude Code or Codex in a terminal, then refresh the LLM Hub.
      </EmptyState>
    );
  }

  return (
    <div className="space-y-2">
      {(!chat || context) && (
        <div className="flex flex-wrap gap-1.5">
          {suggestionsFor(context).map((s) => (
            <button
              key={s.label}
              disabled={busy || waiting}
              onClick={() => void send(s.prompt, s.task)}
              className="rounded-full border border-border px-2.5 py-1 text-xs text-muted hover:border-accent/50 hover:text-fg disabled:opacity-50"
            >
              {s.label}
            </button>
          ))}
        </div>
      )}
      <div className="relative rounded-lg border border-border bg-panel p-2 focus-within:border-accent/50">
        {matches.length > 0 && (
          <ul role="listbox" aria-label="Agents" className="absolute bottom-full left-0 z-10 mb-1 max-h-56 w-96 max-w-full overflow-y-auto rounded-lg border border-border bg-raised py-1 shadow-lg">
            {matches.map((a, i) => (
              <li key={a.id} role="option" aria-selected={i === highlight}>
                <button
                  className={`flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-xs ${i === highlight ? 'bg-border/60' : ''}`}
                  onMouseEnter={() => setHighlight(i)}
                  onMouseDown={(e) => {
                    e.preventDefault(); // keep the caret in the question box
                    complete(a);
                  }}
                >
                  <span className="shrink-0 font-medium text-fg">@{a.name}</span>
                  {a.access === 'edit' && <span className="shrink-0 text-accent">can edit</span>}
                  <span className="truncate text-muted">{a.description}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <Textarea
          ref={ref}
          rows={3}
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            setMention(mentionAt(e.target.value, e.target.selectionStart));
            setHighlight(0);
          }}
          onBlur={() => setMention(null)}
          onKeyDown={onKey}
          placeholder={`${chat && !context ? 'Reply…' : context ? 'Ask about this…' : projectId ? 'Ask about this project…' : 'Ask anything…'}${agents.length ? ' Type @ for an agent' : ''}`}
          className="resize-none border-0 bg-transparent focus:border-0"
        />
        {suggested && (
          <button className="mb-2 ml-1 text-xs text-accent hover:underline" onClick={() => setPicked(`agent:${suggested.id}`)}>
            Use @{suggested.name} for this
          </button>
        )}
        <div className="flex items-center gap-2 px-1">
          <Select value={agent ? `agent:${agent.id}` : picked} onChange={(e) => pick(e.target.value)} className="h-7 w-44 text-xs" title="Who answers">
            <option value="">{chat ? `Keep ${providerName(chat.provider)}` : 'Profile default'}</option>
            {connected.map((p) => (
              <option key={p.id} value={p.id}>
                {providerName(p.id)}
              </option>
            ))}
            {agents.length > 0 && (
              <optgroup label="Agents">
                {agents.map((a) => (
                  <option key={a.id} value={`agent:${a.id}`}>
                    @{a.name}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
          <span className={`text-[11px] ${agent?.access === 'edit' ? 'text-accent' : 'text-muted'}`} title="Claude Code is limited to the project folder. Codex's sandbox blocks writes and network, but not reads elsewhere, so it is told to stay in the project.">
            {!projectId ? '' : agent?.access === 'edit' ? 'Edits your files. You can review and undo it.' : 'Can read the project; never edits it.'}
          </span>
          <span className="ml-auto text-[11px] text-muted">⌘↵</span>
          <Button size="sm" variant="primary" icon={busy ? undefined : Send} disabled={busy || waiting || !typed.text.trim()} onClick={() => void send(prompt, 'ask')}>
            {busy ? 'Starting…' : waiting ? 'Answering…' : chat ? 'Send' : 'Ask'}
          </Button>
        </div>
      </div>
    </div>
  );
}

function HubLink() {
  const { navigate } = useShell();
  return (
    <Button size="sm" icon={Sparkles} onClick={() => navigate('/llm')}>
      Open LLM Hub
    </Button>
  );
}

/** Reads `/commit/<hash>`, `/pr/<n>`, `/working[/<kind>/<path>]` into a context. */
export function parseContext(parts: string[]): AskContext | null {
  const [type, a, ...rest] = parts;
  if (type === 'commit' && a && /^[0-9a-f]{4,40}$/i.test(a)) return { type: 'commit', hash: a };
  if (type === 'pr' && a && /^\d+$/.test(a)) return { type: 'pr', number: Number(a) };
  if (type === 'working') {
    if ((a === 'staged' || a === 'unstaged' || a === 'untracked') && rest.length) return { type: 'working', kind: a, path: decodeURIComponent(rest.join('/')) };
    return { type: 'working' };
  }
  return null;
}

function contextLabel(c: AskContext): string {
  if (c.type === 'commit') return `Commit ${c.hash.slice(0, 7)}`;
  if (c.type === 'pr') return `Pull request #${c.number}`;
  return c.path ? `Changes in ${c.path}` : 'Uncommitted changes';
}

function ContextBar({ context, onRemove }: { context: AskContext; onRemove(): void }) {
  return (
    <div className="flex items-center gap-2 text-sm">
      <Badge tone="blue">{contextLabel(context)}</Badge>
      <span className="text-muted">is included with your message.</span>
      <button className="ml-auto text-xs text-muted hover:text-fg" onClick={onRemove}>
        Remove
      </button>
    </div>
  );
}

// ── A chat ───────────────────────────────────────────────────────────────────

/** Keeps the page scrolled to the end while `content` grows, unless the user scrolled up. Returns "go to the end". */
function useStickToBottom(content: RefObject<HTMLElement | null>, ready: boolean): () => void {
  const stick = useRef(true);
  useEffect(() => {
    const el = content.current;
    const page = el?.closest('main');
    if (!ready || !el || !page) return;
    let last = page.scrollTop;
    const onScroll = () => {
      if (page.scrollHeight - page.scrollTop - page.clientHeight < 80) stick.current = true;
      else if (page.scrollTop < last) stick.current = false;
      last = page.scrollTop;
    };
    const grew = new ResizeObserver(() => {
      if (stick.current) page.scrollTop = page.scrollHeight;
    });
    grew.observe(el);
    page.addEventListener('scroll', onScroll);
    return () => {
      grew.disconnect();
      page.removeEventListener('scroll', onScroll);
    };
  }, [content, ready]);
  return () => {
    stick.current = true;
  };
}

function ChatView({
  id,
  project,
  context,
  onChanged,
}: {
  id: string;
  project: ProjectTabProps['project'];
  context: AskContext | null;
  /** The chat was renamed. */
  onChanged(): void;
}) {
  const { navigate, toast } = useShell();
  const base = `/projects/${project.id}/ask`;
  const chat = useQuery(() => api.chat({ id }), [id]);
  const [name, setName] = useState<string | null>(null);
  useEffect(() => void api.openedChat({ id }).catch(() => {}), [id]);
  const turns = useRef<HTMLDivElement>(null);
  const toBottom = useStickToBottom(turns, Boolean(chat.data));
  useKaizenEvents((e) => {
    if ((e.type === 'llm.run.started' || e.type === 'llm.run.finished') && (e.payload as { chatId?: string }).chatId === id) chat.reload();
  });
  useCrumbs([project.name, 'Ask', chat.data?.title ?? 'Chat'], 2);

  if (chat.error) return <p className="text-sm text-red-400">{chat.error}</p>;
  if (!chat.data) return <Spinner />;
  const c = chat.data;

  async function rename() {
    const title = name?.trim();
    setName(null);
    if (!title || title === c.title) return;
    try {
      await api.renameChat({ id, title });
      chat.reload();
      onChanged();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function remove() {
    if (!window.confirm(`Delete "${c.title}"?\n\nIts messages and notes are removed from Kaizen and can't be recovered.${c.hasEdits ? " Changes agents made stay in your files, but you won't be able to undo them from here." : ''}`)) return;
    try {
      await api.deleteChat({ id });
      navigate(base);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  return (
    <div>
      <header className="mb-4 flex h-8 items-center gap-1">
        {name === null ? (
          <h2 className="min-w-0 flex-1 truncate text-base font-medium text-fg">{c.title}</h2>
        ) : (
          <Input
            autoFocus
            aria-label="Chat name"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => void rename()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void rename();
              if (e.key === 'Escape') setName(null);
            }}
          />
        )}
        <Button size="sm" variant="ghost" icon={Pencil} title="Rename" aria-label="Rename chat" onClick={() => setName(c.title)} />
        <Button size="sm" variant="ghost" icon={Trash2} title="Delete" aria-label="Delete chat" disabled={c.running} onClick={() => void remove()} />
      </header>
      <div ref={turns} className="space-y-8">
        {c.runIds.map((runId) => (
          <RunView key={runId} runId={runId} projectId={project.id} />
        ))}
      </div>
      <div className="sticky bottom-0 mt-6 space-y-2 border-t border-border bg-bg py-3">
        {context && <ContextBar context={context} onRemove={() => navigate(`${base}/chat/${id}`)} />}
        <div className="flex items-center justify-between gap-3">
          {!context && project.isGit ? (
            <button className="text-xs text-accent hover:underline" onClick={() => navigate(`${base}/chat/${id}/working`)}>
              Include uncommitted changes
            </button>
          ) : (
            <span />
          )}
          <button title="Open this project's terminal. ⌘J again comes back here." className="flex items-center gap-1.5 text-xs text-muted hover:text-fg" onClick={() => navigate(`/projects/${project.id}/terminal`)}>
            <SquareTerminal className="h-3.5 w-3.5" /> Terminal <kbd className="font-mono text-[11px]">⌘J</kbd>
          </button>
        </div>
        <AskComposer
          projectId={project.id}
          agentsFrom={sharedId(project)}
          chat={c}
          context={context}
          autoFocus
          onStarted={() => {
            toBottom();
            chat.reload();
            if (context) navigate(`${base}/chat/${id}`);
          }}
        />
      </div>
    </div>
  );
}

/** Your own notes on a chat, saved as you type. */
function ChatNotes({ id }: { id: string }) {
  const notes = useQuery(() => api.chatNotes({ id }), [id]);
  if (notes.error) return <p className="text-sm text-red-400">{notes.error}</p>;
  if (notes.data === undefined || notes.data === null) return <Spinner />;
  return <ChatNotesEditor id={id} initial={notes.data} />;
}

function ChatNotesEditor({ id, initial }: { id: string; initial: string }) {
  const { toast } = useShell();
  const [text, setText] = useState(initial);
  const [state, setState] = useState<'idle' | 'dirty' | 'saved' | 'error'>('idle');
  const latest = useRef(initial);
  /** The last text sent to be saved; null if that failed. */
  const sent = useRef<string | null>(initial);

  const save = useCallback(async () => {
    const notes = latest.current;
    if (notes === sent.current) return;
    sent.current = notes;
    try {
      await api.saveChatNotes({ id, notes });
      if (latest.current === notes) setState('saved');
    } catch (err) {
      sent.current = null;
      setState('error');
      toast(`Couldn't save your notes: ${errorMessage(err)}`, 'error');
    }
  }, [id, toast]);

  // Save shortly after typing stops, and when leaving the chat.
  useEffect(() => {
    const t = setTimeout(() => void save(), 500);
    return () => clearTimeout(t);
  }, [text, save]);
  useEffect(() => () => void save(), [save]);

  return (
    <section>
      <div className="mb-2 flex h-7 items-center justify-between">
        <label htmlFor="chat-notes" className="text-xs font-medium uppercase tracking-wide text-muted">
          Notes
        </label>
        <span className={`text-[11px] ${state === 'error' ? 'text-red-400' : 'text-muted'}`}>
          {state === 'dirty' ? 'Saving…' : state === 'saved' ? 'Saved' : state === 'error' ? 'Not saved' : ''}
        </span>
      </div>
      <Textarea
        id="chat-notes"
        rows={12}
        value={text}
        onChange={(e) => {
          latest.current = e.target.value;
          setText(e.target.value);
          setState('dirty');
        }}
        onBlur={() => void save()}
        placeholder="Your notes on this chat. Only you see them."
        className="resize-y leading-relaxed"
      />
    </section>
  );
}

function NewChat({ project, context, contextPath, chats }: { project: ProjectTabProps['project']; context: AskContext | null; contextPath: string; chats: ChatSummary[] }) {
  const { navigate } = useShell();
  const base = `/projects/${project.id}/ask`;
  const [title, setTitle] = useState('');
  return (
    <div className="space-y-4">
      {context && <ContextBar context={context} onRemove={() => navigate(base)} />}
      <div className="flex flex-wrap items-center gap-2">
        {context && chats.length > 0 && (
          <Select className="w-56" aria-label="Send to" value="" onChange={(e) => navigate(`${base}/chat/${e.target.value}/${contextPath}`)}>
            <option value="">Send to: new chat</option>
            {chats.map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </Select>
        )}
        <Input className="w-72" aria-label="Chat name" maxLength={100} placeholder="Name this chat (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />
      </div>
      <AskComposer projectId={project.id} agentsFrom={sharedId(project)} context={context} newChat={{ title }} autoFocus onStarted={({ chatId }) => navigate(`${base}/chat/${chatId}`)} />
      {!context && (
        <div className="flex flex-wrap gap-2 text-xs text-muted">
          Include:
          {project.isGit && (
            <button className="text-accent hover:underline" onClick={() => navigate(`${base}/working`)}>
              uncommitted changes
            </button>
          )}
          <span>· or use “Ask AI” on a commit or pull request in Changes.</span>
        </div>
      )}
      <p className="text-xs text-muted">A chat remembers everything said in it, and nothing from your other chats.</p>
    </div>
  );
}

function ChatList({ chats, activeId, onOpen }: { chats: ChatSummary[]; activeId?: string; onOpen(id: string): void }) {
  if (chats.length === 0) return <p className="text-sm text-muted">No chats yet.</p>;
  return (
    <ul className="divide-y divide-border rounded-lg border border-border">
      {chats.map((c) => (
        <li key={c.id}>
          <button onClick={() => onOpen(c.id)} className={`w-full px-3 py-2 text-left hover:bg-raised ${activeId === c.id ? 'bg-raised' : ''}`}>
            <span className="block truncate text-[13px] text-fg">{c.title}</span>
            <span className="text-xs text-muted">
              {c.running ? 'Answering…' : `${c.messages} message${c.messages === 1 ? '' : 's'} · ${relativeTime(c.updatedAt)}`}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Project tab. Routes: / (new chat) · /chat/<id> · /run/<id> (standalone agent runs and older one-off questions).
 * The first two take an attachment: …/commit/<hash> · …/pr/<n> · …/working
 */
export function AskTab({ project, subpath }: ProjectTabProps) {
  const { navigate } = useShell();
  const parts = subpath.split('/').filter(Boolean);
  const base = `/projects/${project.id}/ask`;
  const runId = parts[0] === 'run' ? parts[1] : undefined;
  const chatId = parts[0] === 'chat' ? parts[1] : undefined;
  const attached = runId ? [] : chatId ? parts.slice(2) : parts;
  const context = parseContext(attached);
  const chats = useQuery(() => api.chats({ projectId: project.id }), [project.id, chatId]);
  const agentRuns = useQuery(() => api.runs({ projectId: project.id, task: 'agent', standalone: true, limit: 20 }), [project.id]);
  useKaizenEvents((e) => {
    if ((e.type === 'llm.run.started' || e.type === 'llm.run.finished') && (e.payload as { projectId?: string }).projectId === project.id) {
      chats.reload();
      agentRuns.reload();
    }
  });
  useCrumbs(runId ? [project.name, 'Ask', 'Answer'] : !chatId && context ? [project.name, 'Ask', contextLabel(context)] : null, 2);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0">
        {runId ? (
          <RunView runId={runId} projectId={project.id} />
        ) : chatId ? (
          <ChatView key={chatId} id={chatId} project={project} context={context} onChanged={chats.reload} />
        ) : (
          <NewChat project={project} context={context} contextPath={attached.join('/')} chats={chats.data ?? []} />
        )}
      </div>
      <aside className="min-w-0 space-y-6 self-start lg:sticky lg:top-6 lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto">
        {chatId && <ChatNotes key={chatId} id={chatId} />}
        <section>
          <div className="mb-2 flex h-7 items-center justify-between">
            <p className="text-xs font-medium uppercase tracking-wide text-muted">Chats</p>
            {(chatId || runId) && (
              <Button size="sm" variant="ghost" icon={MessageSquarePlus} onClick={() => navigate(base)}>
                New
              </Button>
            )}
          </div>
          {chats.data ? <ChatList chats={chats.data} activeId={chatId} onOpen={(id) => navigate(`${base}/chat/${id}`)} /> : chats.error ? <p className="text-sm text-red-400">{chats.error}</p> : <Spinner />}
        </section>
        {agentRuns.data && agentRuns.data.length > 0 && (
          <section>
            <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">Agent runs</p>
            <RunList runs={agentRuns.data} activeId={runId} onOpen={(id) => navigate(`${base}/run/${id}`)} />
          </section>
        )}
      </aside>
    </div>
  );
}
