export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
}

export interface Table {
  id: string;
  schema: string;
  name: string;
  columns: Column[];
}

export interface Link {
  id: string;
  name: string;
  from: string;
  fromColumns: string[];
  to: string;
  toColumns: string[];
}

export interface DbSchema {
  tables: Table[];
  links: Link[];
}

export interface CatalogRows {
  tables: { id: string; schema: string; name: string }[];
  columns: { table_id: string; name: string; type: string; nullable: boolean }[];
  keys: {
    id: string;
    name: string;
    kind: 'p' | 'f';
    from_id: string;
    to_id: string;
    from_columns: string[];
    to_columns: string[];
  }[];
}

/** Turn catalog rows into the shape shared by the server and diagram. */
export function buildSchema(rows: CatalogRows): DbSchema {
  const tables = rows.tables.map((table) => ({ ...table, columns: [] as Column[] }));
  const byId = new Map(tables.map((table) => [table.id, table]));
  const primary = new Map<string, Set<string>>();
  for (const key of rows.keys) {
    if (key.kind !== 'p' || !byId.has(key.from_id)) continue;
    const names = primary.get(key.from_id) ?? new Set<string>();
    key.from_columns.forEach((name) => names.add(name));
    primary.set(key.from_id, names);
  }
  for (const column of rows.columns) {
    const table = byId.get(column.table_id);
    if (!table) continue;
    table.columns.push({
      name: column.name,
      type: column.type,
      nullable: column.nullable,
      primaryKey: primary.get(table.id)?.has(column.name) ?? false,
    });
  }
  const links = rows.keys
    .filter((key) => key.kind === 'f' && byId.has(key.from_id) && byId.has(key.to_id))
    .map((key) => ({
      id: key.id,
      name: key.name,
      from: key.from_id,
      fromColumns: key.from_columns,
      to: key.to_id,
      toColumns: key.to_columns,
    }));
  return { tables, links };
}
