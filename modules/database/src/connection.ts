export interface Target {
  host: string;
  port: number;
  database: string;
  username: string;
}

export class DatabaseAuthError extends Error {}

export function isSupabaseHost(host: string): boolean {
  const name = host.toLowerCase();
  return name.endsWith('.supabase.co') || name.endsWith('.supabase.com');
}

export function sslForTarget(target: Target): false | { rejectUnauthorized: boolean } {
  if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(target.host.toLowerCase())) return false;
  return { rejectUnauthorized: !isSupabaseHost(target.host) };
}

export function parseConnectionUrl(input: string): { target: Target; password: string } {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Enter a Postgres connection URL. URL-encode special characters in the password.');
  }
  if (url.protocol === 'https:' && isSupabaseHost(url.hostname)) {
    throw new Error('Use the database connection string from Connect → Session pooler in Supabase, not the project URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('Enter a postgres:// or postgresql:// connection URL.');
  }
  let username: string;
  let password: string;
  let database: string;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error('URL-encode special characters in the username, password and database name.');
  }
  if (/\[YOUR[- ]?PASSWORD\]/i.test(password)) throw new Error('Replace [YOUR-PASSWORD] with the real database password.');
  if (!url.hostname || !username || !password || !database || url.hash) {
    throw new Error('The connection URL needs a host, username, password and database. URL-encode special characters in the password.');
  }
  const port = url.port ? Number(url.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The connection URL has an invalid port.');
  return { target: { host: url.hostname, port, database, username }, password };
}

/** Driver errors can include the connection string, so never pass their text to the renderer. */
export function connectionError(err: unknown, target: Target): Error {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
  if (code === '28P01' || code === '28000') return new DatabaseAuthError('The database rejected the username or password.');
  if (['CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(code)) {
    return new Error('The server certificate could not be verified.');
  }
  if (['ETIMEDOUT', 'ETIMEOUT'].includes(code)) return new Error('The database connection timed out.');
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) {
    return new Error(target.host.startsWith('db.') && target.host.endsWith('.supabase.co')
      ? 'Could not reach the database. Try the Supabase Session pooler connection string.'
      : 'Could not reach the database host.');
  }
  return new Error('Could not read the database structure. Check the connection and try again.');
}
