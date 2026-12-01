import type { FastifyInstance } from 'fastify';
import type { LiveSource } from '../../packages/shared/src/live.js';

const fail = (reply: { code(n: number): { send(b: unknown): unknown } }, status: number, code: string, message: string) =>
  reply.code(status).send({ code, message, retryable: false });

/** Read-only routes. Writes (overlay, chat actions) are registered elsewhere. */
export async function registerLiveRoutes(app: FastifyInstance, source: LiveSource): Promise<void> {
  app.get('/api/live', async () => source.current());

  app.get('/api/live/decisions', async (req, reply) => {
    const raw = (req.query as { limit?: unknown }).limit;
    let limit = 50;
    if (raw !== undefined) {
      if (typeof raw !== 'string' || !/^\d{1,3}$/.test(raw)) return fail(reply, 400, 'INVALID_LIMIT', 'limit must be an integer from 1 to 200');
      limit = Number(raw);
      if (limit < 1 || limit > 200) return fail(reply, 400, 'INVALID_LIMIT', 'limit must be an integer from 1 to 200');
    }
    return { decisions: await source.decisions(limit) };
  });

  app.get('/api/live/evidence', async (_req, reply) => {
    const text = await source.evidenceText();
    if (text === null) return fail(reply, 404, 'NOT_FOUND', 'No evidence log yet');
    return reply.header('Cache-Control', 'no-store').type('text/plain; charset=utf-8').send(text);
  });
}
