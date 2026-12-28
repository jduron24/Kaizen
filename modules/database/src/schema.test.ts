import { describe, expect, it } from 'vitest';
import { buildSchema, type CatalogRows } from './schema';

describe('buildSchema', () => {
  it('marks composite primary keys and keeps composite and self links', () => {
    const rows: CatalogRows = {
      tables: [{ id: '1', schema: 'public', name: 'nodes' }, { id: '2', schema: 'public', name: 'edges' }],
      columns: [
        { table_id: '1', name: 'group_id', type: 'integer', nullable: false },
        { table_id: '1', name: 'id', type: 'integer', nullable: false },
        { table_id: '1', name: 'parent_id', type: 'integer', nullable: true },
        { table_id: '2', name: 'from_group', type: 'integer', nullable: false },
        { table_id: '2', name: 'from_id', type: 'integer', nullable: false },
      ],
      keys: [
        { id: 'pk', name: 'nodes_pkey', kind: 'p', from_id: '1', to_id: '0', from_columns: ['group_id', 'id'], to_columns: [] },
        { id: 'edge', name: 'edges_node_fkey', kind: 'f', from_id: '2', to_id: '1', from_columns: ['from_group', 'from_id'], to_columns: ['group_id', 'id'] },
        { id: 'self', name: 'nodes_parent_fkey', kind: 'f', from_id: '1', to_id: '1', from_columns: ['parent_id'], to_columns: ['id'] },
      ],
    };
    const schema = buildSchema(rows);
    expect(schema.tables[0]?.columns.map((column) => column.primaryKey)).toEqual([true, true, false]);
    expect(schema.links.map((link) => link.id)).toEqual(['edge', 'self']);
    expect(schema.links[0]?.toColumns).toEqual(['group_id', 'id']);
  });

  it('keeps empty tables and drops orphan columns and links', () => {
    const schema = buildSchema({
      tables: [{ id: '1', schema: 'public', name: 'empty' }],
      columns: [{ table_id: 'missing', name: 'id', type: 'integer', nullable: false }],
      keys: [{ id: 'missing', name: 'missing_fkey', kind: 'f', from_id: '1', to_id: 'missing', from_columns: ['id'], to_columns: ['id'] }],
    });
    expect(schema).toEqual({ tables: [{ id: '1', schema: 'public', name: 'empty', columns: [] }], links: [] });
  });
});
