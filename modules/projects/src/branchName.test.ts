import { expect, it } from 'vitest';
import { branchNameProblem } from './branchName';

it('checks branch names as you type', () => {
  const taken = [{ short: 'main', remote: false }, { short: 'main', remote: true }, { short: 'shared', remote: true }];
  for (const ok of ['', 'feat/login', 'fix-1.2', 'a@b']) expect(branchNameProblem(ok, taken)).toBeNull();
  for (const bad of ['-x', '/x', 'x/', 'a..b', 'x.lock', 'a//b', '.x', 'HEAD', 'a:b', 'a/.b']) expect(branchNameProblem(bad, taken)).toMatch('allow');
  expect(branchNameProblem('main', taken)).toMatch('You already have');
  expect(branchNameProblem('shared', taken)).toMatch('on the remote');
});
