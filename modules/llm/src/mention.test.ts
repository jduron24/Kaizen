import { describe, expect, it } from 'vitest';
import { mentionAt, parseMention, suggestAgent } from './mention';

const agents = ['reviewer-2', 'reviewer', 'test-writer', 'explainer', 'executer', 'types'].map((name) => ({ name }));
const parsed = (t: string) => {
  const r = parseMention(t, agents);
  return [r.agent?.name ?? null, r.text];
};

describe('agent mentions', () => {
  it('finds the named agent and drops a leading mention', () => {
    expect(parsed('@reviewer look at auth')).toEqual(['reviewer', 'look at auth']);
    expect(parsed('@Reviewer-2: look')).toEqual(['reviewer-2', 'look']);
    expect(parsed('have @executer build it.')).toEqual(['executer', 'have @executer build it.']);
    expect(parsed('over to you, @executer.')).toEqual(['executer', 'over to you, @executer.']);
    expect(parsed('@reviewer')).toEqual(['reviewer', '']);
  });
  it('ignores packages, emails and unknown names', () => {
    for (const t of ['what does @types/node do', 'mail me@reviewer now', '@nobody hi', 'edit @types.d.ts']) expect(parsed(t)).toEqual([null, t]);
  });
  it('knows when a name is being typed', () => {
    expect(mentionAt('hi @rev', 7)).toEqual({ start: 3, query: 'rev' });
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionAt('me@rev', 6)).toBeNull();
    expect(mentionAt('@rev done', 9)).toBeNull();
  });
  it('suggests an agent whose name fits, preferring the original over copies', () => {
    expect(suggestAgent('Review my changes', agents)?.name).toBe('reviewer');
    expect(suggestAgent('add tests for auth', agents)?.name).toBe('test-writer');
    expect(suggestAgent('explain this', agents)?.name).toBe('explainer');
    expect(suggestAgent('what is the retry limit?', agents)).toBeNull();
  });
});
