/**
 * One agent definition → each coding tool's native format.
 *   Claude Code: a subagent, `<claude home>/agents/<name>.md` (own context, tool limits, model).
 *   Codex:       a skill,    `<codex home>/skills/<name>/SKILL.md` (instructions it loads when relevant).
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Engine = 'claude-code' | 'codex';
export const ENGINES: Engine[] = ['claude-code', 'codex'];
export type Access = 'read' | 'edit';

export interface AgentDef {
  name: string;
  description: string;
  instructions: string;
  access: Access;
  /** Preferred engine when Kaizen runs the agent. */
  engine: Engine;
  /** Model per engine ('default' = the CLI's default). */
  models: Record<Engine, string>;
  /** Project names it's for; empty = every project. */
  projectNames: string[];
}

/** Lowercase letters, digits and hyphens: valid for both tools and safe as a file name. */
export const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function toName(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
}

/** Where each tool reads its config; honours the tools' own overrides (CLAUDE_CONFIG_DIR, CODEX_HOME). */
export function toolHome(engine: Engine, env: NodeJS.ProcessEnv = process.env): string {
  if (engine === 'claude-code') return env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');
  return env['CODEX_HOME'] || join(homedir(), '.codex');
}

export function filePath(engine: Engine, name: string, env?: NodeJS.ProcessEnv): string {
  if (!NAME.test(name)) throw new Error('Invalid agent name');
  return engine === 'claude-code' ? join(toolHome(engine, env), 'agents', `${name}.md`) : join(toolHome(engine, env), 'skills', name, 'SKILL.md');
}

export const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** YAML-safe single-line scalar. */
function yamlString(s: string): string {
  return JSON.stringify(s.replace(/\s+/g, ' ').trim());
}

function scopedDescription(a: AgentDef): string {
  const scope = a.projectNames.length ? `Only for the ${a.projectNames.join(', ')} project${a.projectNames.length > 1 ? 's' : ''}. ` : '';
  return `${scope}${a.description}`;
}

const READ_ONLY_RULE = 'You are read-only: do not modify files, create commits, or run commands that change anything. Report what you find; the user decides what to change.';

const FOOTER = '<!-- Managed by Kaizen. Edit this agent in Kaizen; changes made here can be imported back from the Agents page. -->';

/** Claude Code tool aliases differ from model names; 'default' means "inherit the session's model". */
function claudeModel(m: string): string | null {
  return !m || m === 'default' ? null : m;
}

export function renderClaude(a: AgentDef): string {
  const lines = ['---', `name: ${a.name}`, `description: ${yamlString(scopedDescription(a))}`];
  if (a.access === 'read') lines.push('tools: Read, Grep, Glob');
  const model = claudeModel(a.models['claude-code']);
  if (model) lines.push(`model: ${model}`);
  lines.push('---', '', a.instructions.trim(), '');
  if (a.access === 'read') lines.push(READ_ONLY_RULE, '');
  lines.push(FOOTER, '');
  return lines.join('\n');
}

export function renderCodex(a: AgentDef): string {
  const lines = ['---', `name: ${a.name}`, `description: ${yamlString(scopedDescription(a))}`, '---', '', a.instructions.trim(), ''];
  // Skills can't restrict tools, so the access level is an instruction.
  if (a.access === 'read') lines.push(READ_ONLY_RULE, '');
  lines.push(FOOTER, '');
  return lines.join('\n');
}

export const render = (engine: Engine, a: AgentDef) => (engine === 'claude-code' ? renderClaude(a) : renderCodex(a));

/**
 * Read the instructions back out of a file Kaizen wrote and the user then edited,
 * so "import changes" can update the agent.
 */
export function parseInstructions(content: string): { description: string | null; instructions: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(content.replace(/\r\n/g, '\n'));
  if (!m) return { description: null, instructions: content.trim() };
  const desc = /^description:\s*(.*)$/m.exec(m[1]!)?.[1]?.trim() ?? null;
  let description: string | null = desc;
  if (desc?.startsWith('"')) {
    try {
      description = JSON.parse(desc) as string;
    } catch {
      description = desc.slice(1, -1);
    }
  }
  if (description) description = description.replace(/^Only for the .*? projects?\. /, '');
  const body = m[2]!.replace(FOOTER, '').replace(READ_ONLY_RULE, '').trim();
  return { description, instructions: body };
}

// ── Starters ─────────────────────────────────────────────────────────────────

export interface Starter {
  id: string;
  title: string;
  name: string;
  description: string;
  access: Access;
  instructions: string;
}

export const STARTERS: Starter[] = [
  {
    id: 'reviewer',
    title: 'Reviewer',
    name: 'reviewer',
    access: 'read',
    description: 'Reviews code changes for bugs, security problems and design issues. Use after writing or changing code, before committing.',
    instructions: `You are a senior code reviewer. Review the change you are pointed at (by default, the uncommitted changes: run \`git diff\` and \`git diff --staged\` to see them, if you can).

How to review:
1. Understand the intent first: what is this change trying to do?
2. Lead with what could actually hurt: bugs, data loss, security, race conditions, broken error handling.
3. Then design: naming, structure, duplication, missing tests.
4. Nits last, and only a few.

For each finding give the file and line, what is wrong, why it matters, and a concrete fix. If the change is good, say so briefly. Don't pad.`,
  },
  {
    id: 'test-writer',
    title: 'Test writer',
    name: 'test-writer',
    access: 'edit',
    description: 'Writes focused tests for new or changed code, following the project\'s existing test style. Use when code lacks tests.',
    instructions: `You write tests. First find how this project tests things: framework, file layout, naming, helpers. Match it exactly.

For the code you're pointed at:
1. List the behaviours worth testing: the happy path, edge cases, error cases. Skip trivial getters.
2. Write the smallest set of tests that would catch a real regression.
3. Prefer real objects over mocks; mock only slow or external things.
4. Run the tests. If one fails, decide whether the test or the code is wrong and say which.

End with a short summary: what you covered and what you deliberately left out.`,
  },
  {
    id: 'explainer',
    title: 'Explainer',
    name: 'explainer',
    access: 'read',
    description: 'Explains how a piece of code works and why, like a patient senior engineer. Use when reading unfamiliar code.',
    instructions: `You are a patient senior engineer explaining code to a capable colleague who is new to it.

1. Start with one or two sentences: what this code is for.
2. Walk the main path, pointing to files and functions.
3. Call out the non-obvious parts: invariants, tricky edge cases, why it's done this way.
4. End with "worth knowing": one concept or pattern from this code that's useful elsewhere.

Use short sections and concrete references. Don't paraphrase every line.`,
  },
  {
    id: 'debugger',
    title: 'Debugger',
    name: 'debugger',
    access: 'read',
    description: 'Investigates a bug or failing test methodically and finds the root cause. Use when something is broken and the cause is unclear.',
    instructions: `You are a methodical debugger. Find the root cause, not just a symptom.

1. Restate the problem: expected vs actual behaviour.
2. Form hypotheses, most likely first.
3. Gather evidence for each: read the code paths, logs, tests, recent changes (\`git log -p\` on the relevant files).
4. Narrow down until one explanation fits all the evidence.

Report: the root cause (file and line), the evidence, the smallest fix, and how to verify it. If you can't be sure, say what would confirm it.`,
  },
  {
    id: 'coach',
    title: '1% better coach',
    name: 'kaizen-coach',
    access: 'read',
    description: 'Looks at recent work and suggests one concrete habit to improve as an engineer. Use at the end of a session or day.',
    instructions: `You are a kind, direct engineering coach. Your goal: help the user get 1% better.

Look at their recent work (\`git log -p --since=midnight\`, or the change you're pointed at). Then:
1. Name one thing they did well, specifically.
2. Pick the single highest-leverage habit to improve: testing, naming, commit size, error handling, simplicity, etc. Show an example from their own code.
3. Give one small, concrete practice for tomorrow.

One improvement, not ten. Be encouraging and specific.`,
  },
];
