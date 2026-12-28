import { lazy, Suspense, useEffect, useState } from 'react';
import { Database, RefreshCw, Unplug } from 'lucide-react';
import { defineClientModule, errorMessage, moduleClient } from '@kaizen/module-sdk/client';
import { Button, EmptyState, Spinner } from '@kaizen/ui';
import type { ProjectTabProps } from '@kaizen/projects/client';
import { isSupabaseHost } from './connection';
import type server from './server';
import type { DatabaseState } from './server';

const api = moduleClient<typeof server>('database');
const Diagram = lazy(() => import('./Diagram'));

function DatabaseTab({ project }: ProjectTabProps) {
  const [state, setState] = useState<DatabaseState | null | undefined>();
  const [url, setUrl] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [schemaName, setSchemaName] = useState('public');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setState(undefined);
    setError(null);
    setUrl('');
    setPassword('');
    setShowPassword(false);
    void api.get({ projectId: project.id }).then((saved) => {
      if (alive) setState(saved);
    }).catch((err: unknown) => {
      if (alive) {
        setState(null);
        setError(errorMessage(err));
      }
    });
    return () => { alive = false; };
  }, [project.id]);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const connected = await api.connect({ projectId: project.id, url });
      setState(connected);
      setUrl('');
      setPassword('');
      setSchemaName('public');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    if (state && !state.hasPassword && !showPassword) {
      setShowPassword(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await api.refresh({ projectId: project.id, ...(password ? { password } : {}) });
      setState(updated);
      setPassword('');
      setShowPassword(false);
    } catch (err) {
      setError(errorMessage(err));
      setShowPassword(true);
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      await api.disconnect({ projectId: project.id });
      setState(null);
      setUrl('');
      setPassword('');
      setShowPassword(false);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (state === undefined) return <Spinner />;
  if (!state) {
    return (
      <div className="mx-auto max-w-xl rounded-lg border border-border bg-panel p-6">
        <h2 className="mb-2 text-lg font-semibold">Connect a database</h2>
        <p className="mb-5 text-sm text-muted">Paste a Postgres connection URL to see tables, columns and foreign keys. For Supabase, copy the Session pooler string from Connect.</p>
        <form onSubmit={(event) => { event.preventDefault(); void connect(); }} className="space-y-3">
          <label htmlFor="database-url" className="block text-xs font-medium text-muted">Database URL</label>
          <input
            id="database-url"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder="postgresql://…"
            className="w-full rounded-md border border-border bg-bg px-3 py-2 font-mono text-xs text-fg outline-none focus:border-accent"
          />
          <Button type="submit" variant="primary" disabled={busy || !url.trim()}>{busy ? 'Connecting…' : 'Connect'}</Button>
        </form>
        {error && <p role="alert" className="mt-4 text-sm text-red-400">{error}</p>}
      </div>
    );
  }

  const schemas = [...new Set(state.schema.tables.map((table) => table.schema))];
  const activeSchema = schemas.includes(schemaName) ? schemaName : schemas.includes('public') ? 'public' : schemas[0];
  return (
    <div className="flex h-[calc(100vh-15.5rem)] min-h-96 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-panel px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-fg">{state.target.host} / {state.target.database}</p>
          <p className="text-xs text-muted">Last read {new Date(state.readAt).toLocaleString()}</p>
          {isSupabaseHost(state.target.host) && <p className="mt-1 text-xs text-amber-400">Encrypted, server not verified</p>}
        </div>
        {schemas.length > 0 && (
          <select aria-label="Database schema" value={activeSchema} onChange={(event) => setSchemaName(event.target.value)} className="h-8 rounded-md border border-border bg-raised px-2 text-xs text-fg">
            {schemas.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        )}
        <Button size="sm" icon={RefreshCw} disabled={busy} onClick={() => void refresh()}>Refresh</Button>
        <Button size="sm" variant="ghost" icon={Unplug} disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
      </div>
      {showPassword && (
        <form onSubmit={(event) => { event.preventDefault(); void refresh(); }} className="flex items-center gap-2">
          <input
            type="password"
            aria-label="Database password"
            autoComplete="off"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            placeholder="Database password"
            className="h-8 w-64 rounded-md border border-border bg-panel px-3 text-xs text-fg outline-none focus:border-accent"
          />
          <Button type="submit" size="sm" disabled={busy || !password}>{busy ? 'Refreshing…' : 'Refresh'}</Button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      {state.schema.tables.length === 0 ? (
        <EmptyState icon={Database} title="No tables found">The connection worked, but this database has no tables to show.</EmptyState>
      ) : (
        <Suspense fallback={<Spinner />}>
          <Diagram schema={state.schema} schemaName={activeSchema!} />
        </Suspense>
      )}
    </div>
  );
}

export default defineClientModule({
  id: 'database',
  title: 'Database',
  icon: Database,
  extensions: [{ point: 'project.tab', id: 'database', title: 'Database', order: 8, component: DatabaseTab }],
});
