/** What Ask needs to know about an agent. The Agents module depends on this one, so it can't be imported here. */
export interface ChatAgent {
  id: string;
  name: string;
  description: string;
  access: 'read' | 'edit';
  engine: 'claude-code' | 'codex';
  /** Empty: every project. */
  projectIds: string[];
}

/** The agent named by the first `@name` in the text, and the text without it if it comes first. */
export function parseMention<A extends Pick<ChatAgent, 'name'>>(text: string, agents: A[]): { agent: A | null; text: string } {
  // Not followed by a path or more name, so `@types/node` never matches an agent called "types".
  for (const m of text.matchAll(/(^|\s)@([a-z0-9][a-z0-9-]*)(?![\w/@-]|\.\w)/gi)) {
    const agent = agents.find((a) => a.name === m[2]!.toLowerCase());
    if (agent) return { agent, text: text.slice(0, m.index).trim() ? text : text.slice(m.index + m[0].length).replace(/^[\s,:]+/, '') };
  }
  return { agent: null, text };
}

/** The `@partial` being typed right before the caret, if any. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(?:^|\s)@([a-z0-9-]*)$/i.exec(text.slice(0, caret));
  return m ? { start: caret - m[1]!.length - 1, query: m[1]!.toLowerCase() } : null;
}

const TOO_GENERAL = new Set(['agent', 'code', 'helper', 'writer', 'assistant', 'bot']);

/** An agent whose name fits the question: "review my changes" → reviewer, "add tests" → test-writer. */
export function suggestAgent<A extends Pick<ChatAgent, 'name'>>(text: string, agents: A[]): A | null {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  const fits = (a: A) =>
    a.name.split('-').some((part) => {
      const stem = part.replace(/(ers?|ors?|ing)$/, '');
      return stem.length >= 4 && !TOO_GENERAL.has(part) && words.some((w) => w.startsWith(stem));
    });
  // Copies are named reviewer-2, reviewer-3…: prefer the original.
  return agents.filter(fits).sort((a, b) => a.name.length - b.name.length)[0] ?? null;
}
