import { describe, expect, it } from 'vitest';
import { connectionError, isSupabaseHost, parseConnectionUrl, sslForTarget } from './connection';

describe('connection URLs', () => {
  it('decodes fields, defaults the port and ignores query TLS settings', () => {
    const { target, password } = parseConnectionUrl('postgresql://person%40team:p%40ss%2Fword@db.example.com/app%2Ddb?sslmode=disable');
    expect(target).toEqual({ host: 'db.example.com', port: 5432, database: 'app-db', username: 'person@team' });
    expect(password).toBe('p@ss/word');
    expect(sslForTarget(target)).toEqual({ rejectUnauthorized: true });
  });

  it('uses TLS without verification only for Supabase subdomains', () => {
    expect(isSupabaseHost('aws.pooler.supabase.com')).toBe(true);
    expect(sslForTarget({ host: 'aws.pooler.supabase.com', port: 5432, database: 'postgres', username: 'postgres' })).toEqual({ rejectUnauthorized: false });
    expect(sslForTarget({ host: 'db.demo.supabase.co', port: 5432, database: 'postgres', username: 'postgres' })).toEqual({ rejectUnauthorized: false });
    expect(sslForTarget({ host: 'fake-supabase.com', port: 5432, database: 'postgres', username: 'postgres' })).toEqual({ rejectUnauthorized: true });
    expect(sslForTarget({ host: 'supabase.com.evil.test', port: 5432, database: 'postgres', username: 'postgres' })).toEqual({ rejectUnauthorized: true });
    for (const host of ['localhost', '127.0.0.1', '::1', '[::1]']) {
      expect(sslForTarget({ host, port: 5432, database: 'postgres', username: 'postgres' })).toBe(false);
    }
    expect(sslForTarget(parseConnectionUrl('postgres://user:password@[::1]/postgres').target)).toBe(false);
  });

  it('rejects project URLs, placeholders and malformed URLs without echoing secrets', () => {
    expect(() => parseConnectionUrl('https://demo.supabase.co')).toThrow('Session pooler');
    expect(() => parseConnectionUrl('postgres://user:%5BYOUR-PASSWORD%5D@host/db')).toThrow('real database password');
    expect(() => parseConnectionUrl('postgres://user:secret@host/db#fragment')).toThrow('connection URL');
    expect(() => parseConnectionUrl('not-a-url-secret')).toThrow('URL-encode');
    for (const bad of ['postgres://user:secret@host/', 'postgres://user@host/db', 'mysql://user:secret@host/db']) {
      expect(() => parseConnectionUrl(bad)).toThrow();
    }
  });

  it('never exposes the driver error or password', () => {
    const target = { host: 'db.demo.supabase.co', port: 5432, database: 'postgres', username: 'postgres' };
    for (const code of ['28P01', 'ENETUNREACH', 'ETIMEDOUT', 'SELF_SIGNED_CERT_IN_CHAIN', 'unknown']) {
      const message = connectionError({ code, message: 'postgres://postgres:secret@host/db' }, target).message;
      expect(message).not.toContain('secret');
      expect(message).not.toContain('postgres://');
    }
    expect(connectionError({ code: 'ENETUNREACH' }, target).message).toContain('Session pooler');
  });
});
