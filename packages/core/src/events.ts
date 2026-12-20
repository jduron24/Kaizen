import type { DatabaseSync } from 'node:sqlite';
import type { EventHandler, KaizenEvent, Logger } from '@kaizen/module-sdk';

export interface EventBus {
  emit<T>(source: string, type: string, payload: T): KaizenEvent<T>;
  broadcast<T>(source: string, type: string, payload: T): void;
  on(type: string, handler: EventHandler): () => void;
  recent(limit?: number): KaizenEvent[];
}

const EVENT_TYPE = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/;

interface EventRow {
  id: number;
  type: string;
  source: string;
  payload: string;
  ts: string;
}

/** An append-only event log in SQLite, plus in-process pub/sub. */
export function createEventBus(db: DatabaseSync, log: Logger): EventBus {
  const handlers = new Map<string, Set<EventHandler>>();
  const insert = db.prepare('INSERT INTO events (type, source, payload, ts) VALUES (?, ?, ?, ?)');
  const selectRecent = db.prepare('SELECT id, type, source, payload, ts FROM events ORDER BY id DESC LIMIT ?');

  function dispatch(event: KaizenEvent) {
    for (const key of [event.type, '*']) {
      for (const handler of handlers.get(key) ?? []) {
        try {
          handler(event);
        } catch (err) {
          log.error(`Event handler for "${event.type}" threw`, err);
        }
      }
    }
  }

  return {
    emit(source, type, payload) {
      if (!EVENT_TYPE.test(type)) throw new Error(`Invalid event type "${type}"`);
      const ts = new Date().toISOString();
      const json = JSON.stringify(payload ?? null);
      const { lastInsertRowid } = insert.run(type, source, json, ts);
      const event = { id: Number(lastInsertRowid), type, source, payload, ts };
      dispatch(event);
      return event;
    },
    broadcast(source, type, payload) {
      if (!EVENT_TYPE.test(type)) throw new Error(`Invalid event type "${type}"`);
      dispatch({ id: 0, type, source, payload, ts: new Date().toISOString(), ephemeral: true });
    },
    on(type, handler) {
      let set = handlers.get(type);
      if (!set) handlers.set(type, (set = new Set()));
      set.add(handler);
      return () => set.delete(handler);
    },
    recent(limit = 50) {
      const n = Math.max(1, Math.min(500, Math.floor(limit)));
      return (selectRecent.all(n) as unknown as EventRow[]).map((r) => ({
        ...r,
        payload: JSON.parse(r.payload) as unknown,
      }));
    },
  };
}
