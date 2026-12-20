import { historyEnvironment } from '@/lib/history-db';
export async function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    const row = await historyEnvironment().DB.prepare(
      'SELECT observed_at, blocked, live_games FROM worker_health WHERE id=1'
    ).first<{ observed_at: number; blocked: number; live_games: number }>();
    const stale = !row || Date.now() - row.observed_at > 180000;
    const status = stale ? 'poll overdue' : row.blocked ? 'posting blocked' : 'ok';
    return Response.json({ status, lastPoll: row?.observed_at, liveGames: row?.live_games },
      { status: status === 'ok' ? 200 : 503, headers });
  } catch {
    return Response.json({ status: 'health data unavailable' }, { status: 503, headers });
  }
}
