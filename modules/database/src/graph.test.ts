import { describe, expect, it } from 'vitest';
import { buildGraph } from './graph';
import type { DbSchema } from './schema';

describe('buildGraph', () => {
  const columns = Array.from({ length: 15 }, (_, i) => ({ name: `column_${i}`, type: 'integer', nullable: true, primaryKey: i === 14 }));
  const schema: DbSchema = {
    tables: [
      { id: '1', schema: 'public', name: 'items', columns },
      { id: '2', schema: 'public', name: 'children', columns: [{ name: 'item_id', type: 'integer', nullable: false, primaryKey: false }] },
      { id: '3', schema: 'auth', name: 'users', columns: [] },
    ],
    links: [
      { id: 'self', name: 'items_parent', from: '1', to: '1', fromColumns: ['column_0'], toColumns: ['column_14'] },
      { id: 'child', name: 'children_item', from: '2', to: '1', fromColumns: ['item_id'], toColumns: ['column_14'] },
      { id: 'cross', name: 'items_user', from: '1', to: '3', fromColumns: ['column_1'], toColumns: ['id'] },
    ],
  };

  it('limits columns, prioritizes keys and positions same-schema links', () => {
    const graph = buildGraph(schema, 'public');
    expect(graph.nodes).toHaveLength(2);
    expect(graph.edges.map((edge) => edge.id)).toEqual(['self', 'child']);
    expect(graph.nodes[0]?.data.columns).toHaveLength(12);
    expect(graph.nodes[0]?.data.columns[0]?.name).toBe('column_14');
    expect(graph.nodes[0]?.data.hiddenCount).toBe(3);
    expect(graph.nodes[0]?.height).toBe(54 + 13 * 25);
    expect(graph.nodes.every((node) => Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
  });

  it('returns an empty graph for a schema without tables', () => {
    expect(buildGraph(schema, 'missing')).toEqual({ nodes: [], edges: [] });
  });
});
