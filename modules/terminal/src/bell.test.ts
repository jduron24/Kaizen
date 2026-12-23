import { expect, it } from 'vitest';
import { createBellReader } from './bell';

it('hears bells and messages, but not titles or links', () => {
  const read = createBellReader();
  expect(read('plain text\r\n')).toBeNull();
  expect(read('done\x07')).toEqual({ message: null });
  expect(read('\x1b]0;my title\x07$ ')).toBeNull();
  expect(read('\x1b]8;;https://x.com\x1b\\link\x1b]8;;\x1b\\')).toBeNull();
  expect(read('\x1b')).toBeNull();
  expect(read(']0;split ti')).toBeNull();
  expect(read('tle\x07')).toBeNull();
  expect(read('\x1b]9;Claude is waiting\x07')).toEqual({ message: 'Claude is waiting' });
  expect(read('\x1b]9;4;1;50\x07')).toBeNull(); // progress bar
  expect(read('\x1b]777;notify;Build;all good\x1b\\')).toEqual({ message: 'Build: all good' });
});
