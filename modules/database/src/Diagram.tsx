import { useEffect, useMemo, useState } from 'react';
import { Handle, Position, ReactFlow, ReactFlowProvider, useNodesState, useReactFlow, type Edge, type NodeProps } from '@xyflow/react';
import { Maximize2, Search } from 'lucide-react';
import { Button } from '@kaizen/ui';
import { buildGraph, type TableNode } from './graph';
import type { DbSchema, Link, Table } from './schema';
import '@xyflow/react/dist/style.css';

function TableBox({ data, selected }: NodeProps<TableNode>) {
  const { table, columns, foreignKeys, hiddenCount } = data;
  return (
    <div className={`w-[248px] overflow-hidden rounded-lg border bg-panel text-fg shadow-lg ${selected ? 'border-accent' : 'border-border'}`}>
      <Handle type="target" position={Position.Left} className="!border-accent !bg-accent" isConnectable={false} />
      <div className="flex h-[54px] items-center border-b border-border px-3">
        <span className="truncate text-sm font-semibold" title={`${table.schema}.${table.name}`}>{table.name}</span>
      </div>
      {columns.map((column) => (
        <div key={column.name} className="flex h-[25px] items-center gap-1.5 px-3 text-[11px]">
          <span className="w-5 shrink-0 font-semibold text-accent">{column.primaryKey ? 'PK' : foreignKeys.includes(column.name) ? 'FK' : ''}</span>
          <span className="min-w-0 flex-1 truncate" title={column.name}>{column.name}</span>
          <span className="max-w-20 truncate text-muted" title={column.type}>{column.type}</span>
        </div>
      ))}
      {hiddenCount > 0 && <div className="flex h-[25px] items-center px-3 text-[11px] text-muted">+{hiddenCount} more</div>}
      <Handle type="source" position={Position.Right} className="!border-accent !bg-accent" isConnectable={false} />
    </div>
  );
}

const nodeTypes = { table: TableBox };

function relationshipLabel(link: Link, other: Table | undefined): string {
  return `${other ? `${other.schema}.${other.name}` : 'Unknown table'} · ${link.fromColumns.join(', ')} → ${link.toColumns.join(', ')}`;
}

function DiagramContent({ schema, schemaName }: { schema: DbSchema; schemaName: string }) {
  const layout = useMemo(() => buildGraph(schema, schemaName), [schema, schemaName]);
  const [nodes, setNodes, onNodesChange] = useNodesState<TableNode>(layout.nodes);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const { setCenter, fitView } = useReactFlow<TableNode, Edge>();

  useEffect(() => {
    setNodes(layout.nodes);
    setSelectedId(null);
    void fitView({ padding: 0.15, duration: 200 });
  }, [layout, setNodes, fitView]);

  const selected = schema.tables.find((table) => table.id === selectedId);
  const outgoing = schema.links.filter((link) => link.from === selectedId);
  const incoming = schema.links.filter((link) => link.to === selectedId);
  const related = new Set(schema.links.filter((link) => link.from === selectedId || link.to === selectedId).flatMap((link) => [link.from, link.to]));
  const visibleNodes = nodes.map((node) => ({ ...node, selected: node.id === selectedId, style: { opacity: selectedId && node.id !== selectedId && !related.has(node.id) ? 0.35 : 1 } }));
  const visibleEdges = layout.edges.map((edge) => ({
    ...edge,
    style: { stroke: selectedId && edge.source !== selectedId && edge.target !== selectedId ? 'var(--color-border)' : 'var(--color-accent)', opacity: selectedId && edge.source !== selectedId && edge.target !== selectedId ? 0.25 : 0.9 },
    labelStyle: { fill: 'var(--color-muted)', fontSize: 10 },
  }));
  const matches = search.trim() ? schema.tables.filter((table) => table.schema === schemaName && table.name.toLowerCase().includes(search.trim().toLowerCase())).slice(0, 10) : [];

  function choose(id: string) {
    setSelectedId(id);
    setSearch('');
    const node = nodes.find((item) => item.id === id);
    if (node) void setCenter(node.position.x + (node.width ?? 248) / 2, node.position.y + (node.height ?? 100) / 2, { zoom: 1, duration: 250 });
  }

  const lookup = (id: string) => schema.tables.find((table) => table.id === id);
  return (
    <div className="flex min-h-0 flex-1 overflow-hidden rounded-lg border border-border bg-bg">
      <div className="relative min-w-0 flex-1">
        <ReactFlow
          nodes={visibleNodes}
          edges={visibleEdges}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onNodeClick={(_event, node) => setSelectedId(node.id)}
          onPaneClick={() => setSelectedId(null)}
          nodesConnectable={false}
          deleteKeyCode={null}
          onlyRenderVisibleElements
          fitView
          className="bg-bg"
        />
        <div className="absolute left-3 top-3 z-10 flex gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-muted" />
            <input
              aria-label="Search tables"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search tables"
              className="h-8 w-48 rounded-md border border-border bg-panel pl-8 pr-2 text-xs text-fg outline-none focus:border-accent"
            />
            {matches.length > 0 && (
              <div className="absolute mt-1 max-h-56 w-48 overflow-auto rounded-md border border-border bg-panel p-1 shadow-lg">
                {matches.map((table) => <button key={table.id} className="block w-full truncate rounded px-2 py-1.5 text-left text-xs hover:bg-raised" onClick={() => choose(table.id)}>{table.name}</button>)}
              </div>
            )}
          </div>
          <Button size="sm" icon={Maximize2} title="Fit diagram" aria-label="Fit diagram" onClick={() => void fitView({ padding: 0.15, duration: 250 })} />
        </div>
      </div>
      {selected && (
        <aside className="w-72 shrink-0 overflow-y-auto border-l border-border bg-panel p-4 text-xs">
          <p className="text-muted">{selected.schema}</p>
          <h3 className="mb-4 text-base font-semibold text-fg">{selected.name}</h3>
          <h4 className="mb-2 font-medium text-fg">Columns</h4>
          <ul className="space-y-1.5">
            {selected.columns.map((column) => (
              <li key={column.name} className="flex gap-2">
                <span className="min-w-0 flex-1 break-all text-fg">{column.name}{column.primaryKey ? ' · PK' : ''}</span>
                <span className="text-right text-muted">{column.type}{column.nullable ? '?' : ''}</span>
              </li>
            ))}
          </ul>
          <h4 className="mb-2 mt-5 font-medium text-fg">Points to</h4>
          {outgoing.length ? <ul className="space-y-2">{outgoing.map((link) => <li key={link.id} className="break-words text-muted">{relationshipLabel(link, lookup(link.to))}</li>)}</ul> : <p className="text-muted">None</p>}
          <h4 className="mb-2 mt-5 font-medium text-fg">Pointed to by</h4>
          {incoming.length ? <ul className="space-y-2">{incoming.map((link) => <li key={link.id} className="break-words text-muted">{relationshipLabel(link, lookup(link.from))}</li>)}</ul> : <p className="text-muted">None</p>}
        </aside>
      )}
    </div>
  );
}

export default function Diagram(props: { schema: DbSchema; schemaName: string }) {
  return <ReactFlowProvider><DiagramContent {...props} /></ReactFlowProvider>;
}
