import dagre from '@dagrejs/dagre';
import type { Edge, Node } from '@xyflow/react';
import type { Column, DbSchema, Table } from './schema';

export interface TableData extends Record<string, unknown> {
  table: Table;
  columns: Column[];
  foreignKeys: string[];
  hiddenCount: number;
}

export type TableNode = Node<TableData, 'table'>;

const WIDTH = 248;
const HEADER = 54;
const ROW = 25;

export function buildGraph(schema: DbSchema, schemaName: string): { nodes: TableNode[]; edges: Edge[] } {
  const tables = schema.tables.filter((table) => table.schema === schemaName);
  const ids = new Set(tables.map((table) => table.id));
  const graph = new dagre.graphlib.Graph({ multigraph: true });
  graph.setGraph({ rankdir: 'LR', nodesep: 42, ranksep: 90, marginx: 24, marginy: 24 });
  graph.setDefaultEdgeLabel(() => ({}));
  const nodes = tables.map((table): TableNode => {
    const foreignKeys = new Set(schema.links.filter((link) => link.from === table.id).flatMap((link) => link.fromColumns));
    const rank = (column: Column) => column.primaryKey ? 2 : foreignKeys.has(column.name) ? 1 : 0;
    const columns = [...table.columns].sort((a, b) => rank(b) - rank(a)).slice(0, 12);
    const hiddenCount = table.columns.length - columns.length;
    const height = HEADER + columns.length * ROW + (hiddenCount ? ROW : 0);
    graph.setNode(table.id, { width: WIDTH, height });
    return { id: table.id, type: 'table', position: { x: 0, y: 0 }, data: { table, columns, foreignKeys: [...foreignKeys], hiddenCount }, width: WIDTH, height };
  });
  const edges = schema.links.filter((link) => ids.has(link.from) && ids.has(link.to)).map((link): Edge => {
    graph.setEdge(link.from, link.to, {}, link.id);
    return { id: link.id, source: link.from, target: link.to, type: 'smoothstep', label: link.name };
  });
  if (nodes.length) dagre.layout(graph);
  for (const node of nodes) {
    const position = graph.node(node.id);
    node.position = { x: position.x - node.width! / 2, y: position.y - node.height! / 2 };
  }
  return { nodes, edges };
}
