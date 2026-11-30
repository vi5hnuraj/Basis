import { describe, expect, it } from 'vitest';
import { resolveOrigin } from '../../apps/server/origin.js';

describe('resolveOrigin', () => {
  it('defaults to localhost on the server port', () => {
    expect(resolveOrigin({}, 3100)).toBe('http://localhost:3100');
    expect(resolveOrigin({}, 8080)).toBe('http://localhost:8080');
  });

  it('uses APP_BASE_URL when it is set', () => {
    expect(resolveOrigin({ APP_BASE_URL: 'https://basis.example.app' }, 3100)).toBe('https://basis.example.app');
  });

  it('reduces the value to a bare origin, so a trailing slash or path cannot silently reject every request', () => {
    expect(resolveOrigin({ APP_BASE_URL: 'https://basis.example.app/' }, 3100)).toBe('https://basis.example.app');
    expect(resolveOrigin({ APP_BASE_URL: 'https://basis.example.app/some/path?x=1' }, 3100)).toBe('https://basis.example.app');
    expect(resolveOrigin({ APP_BASE_URL: 'HTTPS://Basis.Example.App' }, 3100)).toBe('https://basis.example.app');
    expect(resolveOrigin({ APP_BASE_URL: ' https://basis.example.app ' }, 3100)).toBe('https://basis.example.app');
  });

  it("falls back to Render's external URL, which Render sets on every service", () => {
    expect(resolveOrigin({ RENDER_EXTERNAL_URL: 'https://basis-sandbox.onrender.com' }, 10000)).toBe(
      'https://basis-sandbox.onrender.com',
    );
  });

  it('lets an explicit APP_BASE_URL win, for example when another site fronts the service', () => {
    expect(
      resolveOrigin({ APP_BASE_URL: 'https://basis.vercel.app', RENDER_EXTERNAL_URL: 'https://basis-sandbox.onrender.com' }, 10000),
    ).toBe('https://basis.vercel.app');
  });

  it('treats a blank value as unset', () => {
    expect(resolveOrigin({ APP_BASE_URL: '  ', RENDER_EXTERNAL_URL: '' }, 3100)).toBe('http://localhost:3100');
  });

  it.each(['not a url', 'javascript:alert(1)', 'ftp://example.com', '//no-scheme.example.com'])('rejects %s', (bad) => {
    expect(() => resolveOrigin({ APP_BASE_URL: bad }, 3100)).toThrow('INVALID_APP_BASE_URL');
  });
});
