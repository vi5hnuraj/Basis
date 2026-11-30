/**
 * The one origin allowed to make state-changing requests. The API rejects any POST whose `Origin` header is not
 * exactly this value, which is its CSRF guard.
 *
 * Order: explicit APP_BASE_URL, then Render's RENDER_EXTERNAL_URL (set on every Render service), then
 * http://localhost:<port>. The value is reduced to a bare origin, because a trailing slash or a path would
 * never equal a browser's Origin header and would silently reject every click.
 */
export function resolveOrigin(env: Record<string, string | undefined>, port: number): string {
  const explicit = env.APP_BASE_URL?.trim() || env.RENDER_EXTERNAL_URL?.trim();
  if (!explicit) return `http://localhost:${port}`;
  let url: URL;
  try {
    url = new URL(explicit);
  } catch {
    throw Error('INVALID_APP_BASE_URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw Error('INVALID_APP_BASE_URL');
  return url.origin;
}
