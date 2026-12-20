import { validSnapshot } from '@/lib/history';
import { historyEnvironment, saveSnapshots } from '@/lib/history-db';
export async function POST(request: Request) {
  const secret = historyEnvironment().HISTORY_INGEST_SECRET;
  if (!secret || request.headers.get('Authorization') !== `Bearer ${secret}`) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (Number(request.headers.get('Content-Length')) > 1000000) return Response.json({ error: 'Too large' }, { status: 413 });
  try {
    const text = await request.text();
    if (text.length > 1000000) return Response.json({ error: 'Too large' }, { status: 413 });
    const samples: unknown = JSON.parse(text);
    if (!Array.isArray(samples) || samples.length > 100 || !samples.every(validSnapshot)) return Response.json({ error: 'Invalid snapshots' }, { status: 400 });
    await saveSnapshots(samples);
    // Authenticated heartbeats come from successful production polls only.
    const at = Number(request.headers.get('X-Poll-At'));
    const blocked = request.headers.get('X-Posting-Blocked');
    const count = Number(request.headers.get('X-Live-Games'));
    if (Number.isSafeInteger(at) && Math.abs(Date.now() - at) < 120000 && (blocked === '0' || blocked === '1')
        && Number.isInteger(count) && count >= 0 && count <= 32) {
      await historyEnvironment().DB.prepare(
        'INSERT INTO worker_health (id,observed_at,blocked,live_games) VALUES (1,?,?,?) ON CONFLICT(id) DO UPDATE SET observed_at=excluded.observed_at,blocked=excluded.blocked,live_games=excluded.live_games WHERE excluded.observed_at > worker_health.observed_at'
      ).bind(at, Number(blocked), count).run();
    }
    return Response.json({ saved: samples.length });
  } catch { return Response.json({ error: 'Could not save history' }, { status: 503 }); }
}
