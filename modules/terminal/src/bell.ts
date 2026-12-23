/**
 * Finds programs asking for attention in terminal output: the bell, or a message sent as
 * OSC 9 (iTerm2) or OSC 777 (urxvt). Titles and links also end in a bell character, so those are skipped.
 */
export function createBellReader(): (data: string) => { message: string | null } | null {
  /** The body of an unfinished OSC sequence, which can be split across reads. */
  let osc: string | null = null;
  let escaped = false;

  return (data) => {
    if (osc === null && !escaped && !data.includes('\x07') && !data.includes('\x1b]') && !data.endsWith('\x1b')) return null;
    let found: { message: string | null } | null = null;
    const finish = () => {
      const message = /^9;(?!\d+(;|$))(.+)/s.exec(osc!)?.[2] ?? /^777;notify;(.+)/s.exec(osc!)?.[1]?.replace(';', ': ');
      if (message) found = { message: message.replace(/\s+/g, ' ').trim().slice(0, 200) };
      osc = null;
    };
    for (const c of data) {
      if (osc !== null) {
        if (c === '\x07' || (escaped && c === '\\')) finish();
        else if (c !== '\x1b' && osc.length < 1000) osc += c;
      } else if (escaped && c === ']') osc = '';
      else if (c === '\x07') found ??= { message: null };
      escaped = c === '\x1b';
    }
    return found;
  };
}
