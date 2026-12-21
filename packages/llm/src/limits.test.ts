import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UsageUnsupportedError, parseClaudeUsage, parseCodexLimits, readLimits } from './limits';
import { tightestWindow } from './types';

const NOW = Date.parse('2026-12-21T14:40:00Z');
const USAGE = `You are currently using your subscription to power your Claude Code usage

Current session: 19% used · 1h 40m of 5h · resets Dec 21 at 12pm (America/Chicago)
Current week (all models): 50% used · day 5 of 7 · resets Dec 23 at 11am (America/Chicago)

What's contributing to your usage?
  100%  Start fresh when you switch tasks`;

describe('claude /usage text', () => {
  it('reads both limits and their reset times', () => {
    expect(parseClaudeUsage(USAGE, NOW)).toEqual([
      { name: '5-hour', utilization: 0.19, resetsAt: '2026-12-21T18:00:00.000Z', status: 'allowed' },
      { name: '7-day', utilization: 0.5, resetsAt: '2026-12-23T17:00:00.000Z', status: 'allowed' },
    ]);
  });
  it('handles model-specific weeks, minutes, missing dates and full limits', () => {
    const w = parseClaudeUsage('Current session: 100% used · resets 9:30am (America/Chicago)\nCurrent week (Opus): 7.5% used', NOW);
    expect(w).toEqual([
      { name: '5-hour', utilization: 1, resetsAt: '2026-12-21T15:30:00.000Z', status: 'rejected' },
      { name: '7-day (Opus)', utilization: 0.075, resetsAt: null, status: 'allowed' },
    ]);
  });
  it('picks the right year around New Year, and tomorrow for a time already past', () => {
    expect(parseClaudeUsage('Current week: 1% used · resets Jan 2 at 1am (UTC)', Date.parse('2026-12-30T00:00:00Z'))[0]!.resetsAt).toBe('2027-01-02T01:00:00.000Z');
    expect(parseClaudeUsage('Current session: 1% used · resets 1am (UTC)', NOW)[0]!.resetsAt).toBe('2026-12-22T01:00:00.000Z');
  });
  it('returns nothing for text it does not recognise', () => {
    expect(parseClaudeUsage('Usage is now shown on the web.', NOW)).toEqual([]);
  });
});

describe('codex limits', () => {
  it('names windows by length and skips missing ones', () => {
    expect(
      parseCodexLimits({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797882041 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null } } }),
    ).toEqual([
      { name: '5-hour', utilization: 0.12, resetsAt: new Date(1797882041000).toISOString(), status: 'allowed' },
      { name: '7-day', utilization: 1, resetsAt: null, status: 'rejected' },
    ]);
    expect(parseCodexLimits({ rateLimits: { primary: null } })).toEqual([]);
    expect(parseCodexLimits(null)).toEqual([]);
  });
});

describe('tightest window', () => {
  it('picks the fullest limit, ignoring ones that already reset', () => {
    const windows = parseClaudeUsage(USAGE, NOW);
    expect(tightestWindow(windows, NOW)?.name).toBe('7-day');
    expect(tightestWindow(windows, Date.parse('2026-12-24T00:00:00Z'))).toBeNull();
  });
});

describe('reading from the CLIs', () => {
  let dir: string;
  const fake = (name: string, body: string) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/usr/bin/env node\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  beforeAll(() => void (dir = mkdtempSync(join(tmpdir(), 'kaizen-limits-'))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('runs the Claude /usage command', async () => {
    const binary = fake('claude', `console.log(JSON.stringify({ local_command: 'usage', result: ${JSON.stringify(USAGE)} }))`);
    expect((await readLimits('claude-code', { cwd: dir, binary })).map((w) => w.utilization)).toEqual([0.19, 0.5]);
  });
  it('spots a Claude version that treated /usage as a prompt', async () => {
    const binary = fake('claude-old', `console.log(JSON.stringify({ result: 'What would you like to know?' }))`);
    await expect(readLimits('claude-code', { cwd: dir, binary })).rejects.toBeInstanceOf(UsageUnsupportedError);
  });
  it('talks to the Codex app server', async () => {
    const binary = fake(
      'codex',
      `require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
        const m = JSON.parse(l);
        if (m.method === 'initialize') console.log(JSON.stringify({ id: m.id, result: {} }));
        if (m.method === 'account/rateLimits/read') console.log(JSON.stringify({ id: m.id, result: { rateLimits: { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: null } } } }));
      });`,
    );
    expect(await readLimits('codex', { cwd: dir, binary })).toEqual([{ name: '5-hour', utilization: 0.42, resetsAt: null, status: 'allowed' }]);
  });
  it('reports a CLI that exits or is cancelled', async () => {
    await expect(readLimits('codex', { cwd: dir, binary: fake('codex-exit', 'process.exit(1)') })).rejects.toThrow("didn't report");
    const ac = new AbortController();
    const p = readLimits('codex', { cwd: dir, binary: fake('codex-hang', 'setInterval(() => {}, 1000)'), signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toThrow('Cancelled');
  });
});
