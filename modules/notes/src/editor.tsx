import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Columns2, Eye, PenLine, Trash2 } from 'lucide-react';
import { errorMessage, useCrumbs, useKaizenEvents, useShell } from '@kaizen/module-sdk/client';
import { Badge, Button, Select, Spinner, relativeTime } from '@kaizen/ui';
import { projectsApi } from '@kaizen/projects/client';
import type { AdrStatus, Note } from './server';
import { MarkdownView } from './markdown';
import { notesApi } from './api';

type Mode = 'write' | 'split' | 'preview';
type SaveState = 'saved' | 'dirty' | 'saving' | 'error';

const MODE_KEY = 'kaizen.notes.mode';
export const typeLabel = { note: 'Note', adr: 'ADR', diagram: 'Diagram' } as const;

export function adrLabel(n: { number: number | null }) {
  return n.number ? `ADR-${String(n.number).padStart(4, '0')}` : 'ADR';
}

export function NoteEditor({
  id,
  crumbs = [],
  onDeleted,
}: {
  id: string;
  /** Breadcrumbs before the note's title. */
  crumbs?: string[];
  onDeleted(): void;
}) {
  const { toast } = useShell();
  const [note, setNote] = useState<Note | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [state, setState] = useState<SaveState>('saved');
  const [mode, setModeState] = useState<Mode>(() => (localStorage.getItem(MODE_KEY) as Mode) || 'split');
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const latest = useRef({ title, body, state });
  latest.current = { title, body, state };
  useCrumbs(note ? [...crumbs, title || 'Untitled'] : null, 2);

  const setMode = (m: Mode) => {
    localStorage.setItem(MODE_KEY, m);
    setModeState(m);
  };

  const load = useCallback(() => {
    notesApi
      .get({ id })
      .then((n) => {
        setNote(n);
        setTitle(n.title);
        setBody(n.body);
        setState('saved');
        setError(null);
      })
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [id]);

  useEffect(load, [load]);
  useEffect(() => {
    void projectsApi.list({ includeArchived: true }).then((ps) => setProjects(ps.map((p) => ({ id: p.id, name: p.name }))));
  }, []);

  const save = useCallback(async () => {
    const { title: t, body: b, state: s } = latest.current;
    if (s === 'saved' || s === 'saving') return;
    setState('saving');
    try {
      const summary = await notesApi.save({ id, title: t, body: b });
      setNote((n) => (n ? { ...n, ...summary, body: b } : n));
      // Only mark saved if nothing changed while the save was in flight.
      setState(latest.current.title === t && latest.current.body === b ? 'saved' : 'dirty');
    } catch (err) {
      setState('error');
      toast(`Couldn't save: ${errorMessage(err)}`, 'error');
    }
  }, [id, toast]);

  // Autosave shortly after typing stops.
  useEffect(() => {
    if (state !== 'dirty') return;
    const t = setTimeout(() => void save(), 700);
    return () => clearTimeout(t);
  }, [state, title, body, save]);

  // Save on leave.
  useEffect(() => () => void save(), [save]);

  // The file changed outside Kaizen: reload if there are no unsaved edits here.
  useKaizenEvents((e) => {
    if (e.type === 'notes.changed' && latest.current.state === 'saved') load();
  });

  const edit = (patch: { title?: string; body?: string }) => {
    if (patch.title !== undefined) setTitle(patch.title);
    if (patch.body !== undefined) setBody(patch.body);
    setState('dirty');
  };

  async function updateMeta(patch: { status?: AdrStatus; projectId?: string | null }) {
    try {
      await save();
      const summary = await notesApi.save({ id, ...patch });
      setNote((n) => (n ? { ...n, ...summary } : n));
      if (patch.projectId !== undefined) {
        const name = projects.find((p) => p.id === patch.projectId)?.name ?? 'Inbox';
        toast(`Moved to ${name}`);
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  async function remove() {
    if (!note || !window.confirm(`Delete "${title}"?\n\nThe file moves to the notes trash folder.`)) return;
    setState('saved'); // nothing to flush
    await notesApi.remove({ id });
    toast('Note deleted');
    onDeleted();
  }

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      void save();
    }
  }

  function onTextareaKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget;
      const { selectionStart: a, selectionEnd: b } = el;
      const next = `${body.slice(0, a)}  ${body.slice(b)}`;
      edit({ body: next });
      requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
    }
  }

  if (error) return <p className="text-sm text-red-400">{error}</p>;
  if (!note) return <Spinner />;

  return (
    <div className="flex h-[calc(100vh-11rem)] min-h-[420px] flex-col" onKeyDown={onKeyDown}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Badge tone={note.type === 'adr' ? 'blue' : note.type === 'diagram' ? 'accent' : 'neutral'}>
          {note.type === 'adr' ? adrLabel(note) : typeLabel[note.type]}
        </Badge>
        {note.type === 'adr' && (
          <Select
            className="h-7 w-auto text-xs"
            value={note.status ?? 'proposed'}
            onChange={(e) => void updateMeta({ status: e.target.value as AdrStatus })}
          >
            <option value="proposed">Proposed</option>
            <option value="accepted">Accepted</option>
            <option value="superseded">Superseded</option>
            <option value="deprecated">Deprecated</option>
          </Select>
        )}
        <Select
          className="h-7 w-auto max-w-48 text-xs"
          value={note.projectId ?? ''}
          title="Project"
          onChange={(e) => void updateMeta({ projectId: e.target.value || null })}
        >
          <option value="">Inbox (no project)</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
        <span className="ml-auto text-xs text-muted">
          {state === 'saving' ? 'Saving…' : state === 'dirty' ? 'Unsaved' : state === 'error' ? 'Save failed' : `Saved · ${relativeTime(note.updatedAt)}`}
        </span>
        <div className="flex rounded-md border border-border p-0.5">
          {(
            [
              ['write', PenLine, 'Write'],
              ['split', Columns2, 'Split'],
              ['preview', Eye, 'Preview'],
            ] as const
          ).map(([m, Icon, label]) => (
            <button
              key={m}
              title={label}
              onClick={() => setMode(m)}
              className={`rounded px-1.5 py-1 ${mode === m ? 'bg-raised text-fg' : 'text-muted hover:text-fg'}`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>
        <Button variant="ghost" size="sm" icon={Trash2} title="Delete note" onClick={() => void remove()} />
      </div>

      <input
        value={title}
        onChange={(e) => edit({ title: e.target.value })}
        placeholder="Untitled"
        className="mb-3 w-full bg-transparent text-xl font-semibold tracking-tight text-fg outline-none placeholder:text-muted"
      />

      <div className={`grid min-h-0 flex-1 gap-4 ${mode === 'split' ? 'grid-cols-2' : 'grid-cols-1'}`}>
        {mode !== 'preview' && (
          <textarea
            value={body}
            onChange={(e) => edit({ body: e.target.value })}
            onKeyDown={onTextareaKey}
            spellCheck
            placeholder="Write in markdown. Use ```mermaid blocks for diagrams."
            className="h-full resize-none select-text rounded-lg border border-border bg-panel p-4 font-mono text-[13px] leading-relaxed text-fg outline-none focus:border-accent/40"
          />
        )}
        {mode !== 'write' && (
          <div className="h-full overflow-y-auto rounded-lg border border-border bg-panel p-5">
            {body.trim() ? <MarkdownView source={body} /> : <p className="text-sm text-muted">Nothing to preview yet.</p>}
          </div>
        )}
      </div>
    </div>
  );
}
