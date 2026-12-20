import { parse, stringify } from 'yaml';

export type NoteType = 'note' | 'adr' | 'diagram';
export type AdrStatus = 'proposed' | 'accepted' | 'superseded' | 'deprecated';
export const NOTE_TYPES: NoteType[] = ['note', 'adr', 'diagram'];
export const ADR_STATUSES: AdrStatus[] = ['proposed', 'accepted', 'superseded', 'deprecated'];

export interface NoteMeta {
  id: string;
  title: string;
  type: NoteType;
  /** ADRs only. */
  status?: AdrStatus;
  /** ADRs only: sequential per project. */
  number?: number;
  created: string;
  updated: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/**
 * Parse a note file. Files without (valid) frontmatter are accepted: the title comes from
 * the first `# heading` or the file name, so you can drop any markdown file into the folder.
 */
export function parseNote(
  source: string,
  fallback: { fileName: string; mtime: Date },
): { meta: Partial<NoteMeta>; body: string; hadFrontmatter: boolean } {
  const m = FRONTMATTER.exec(source);
  let data: Record<string, unknown> = {};
  let body = source;
  if (m) {
    try {
      const parsed: unknown = parse(m[1] ?? '');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      body = source.slice(m[0].length).replace(/^\r?\n/, ''); // the blank line after frontmatter
    } catch {
      // Invalid YAML: treat the whole file as body.
    }
  }

  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  const fromName = fallback.fileName
    .replace(/\.md$/i, '')
    .replace(/^\d{4}-\d{2}-\d{2}-/, '')
    .replace(/^adr-\d+-/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : str(v));
  const type = NOTE_TYPES.includes(data['type'] as NoteType) ? (data['type'] as NoteType) : 'note';

  const meta: Partial<NoteMeta> = {
    id: str(data['id']),
    title: str(data['title']) ?? heading ?? (fromName || 'Untitled'),
    type,
    created: iso(data['created']) ?? fallback.mtime.toISOString(),
    updated: iso(data['updated']) ?? fallback.mtime.toISOString(),
  };
  if (type === 'adr') {
    meta.status = ADR_STATUSES.includes(data['status'] as AdrStatus) ? (data['status'] as AdrStatus) : 'proposed';
    const n = Number(data['number']);
    if (Number.isInteger(n) && n > 0) meta.number = n;
  }
  return { meta, body, hadFrontmatter: Boolean(m) && Object.keys(data).length > 0 };
}

export function serializeNote(meta: NoteMeta, body: string): string {
  const data: Record<string, unknown> = { id: meta.id, title: meta.title, type: meta.type };
  if (meta.type === 'adr') {
    data['status'] = meta.status ?? 'proposed';
    if (meta.number) data['number'] = meta.number;
  }
  data['created'] = meta.created;
  data['updated'] = meta.updated;
  return `---\n${stringify(data).trimEnd()}\n---\n\n${body.replace(/^\n+/, '')}`;
}

export function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'untitled'
  );
}

export const TEMPLATES: Record<NoteType, string> = {
  note: '',
  adr: `## Context

What is the issue that is motivating this decision?

## Decision

What are we going to do?

## Alternatives considered

- Option A: why not
- Option B: why not

## Consequences

What becomes easier or harder because of this decision?
`,
  diagram: `\`\`\`mermaid
flowchart LR
  client[Client] --> api[API]
  api --> db[(Database)]
  api --> queue[[Queue]]
\`\`\`

What this diagram shows, and what it leaves out.
`,
};
