import type { PregameLine } from '../web/lib/pregame';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BotConfig } from './config';
import type { Post } from './policy';
import { EMPTY_HISTORY, type BotGame, type GameHistory } from './types';
import { snapshot, type Snapshot } from '../web/lib/history';
import { quarterUpdate } from './quarter-updates';
import type { Probabilities } from '../web/lib/live-probabilities';

export class Store {
  private db: DatabaseSync;
  constructor(path: string, mode: 'live' | 'dry-run') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS posts (
        key TEXT PRIMARY KEY, game_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        probability REAL NOT NULL, created_at INTEGER NOT NULL,
        status TEXT NOT NULL, tweet_id TEXT, error TEXT, milestone REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS posts_game ON posts(game_id, created_at);
      CREATE TABLE IF NOT EXISTS observations (
        game_id TEXT PRIMARY KEY, observed_at INTEGER NOT NULL, phase TEXT NOT NULL,
        probability REAL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, observed_at INTEGER NOT NULL, payload TEXT NOT NULL, uploaded INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS idx_snapshots_pending ON snapshots(uploaded, observed_at);
      CREATE INDEX IF NOT EXISTS idx_snapshots_game ON snapshots(json_extract(payload, '$.gameId'), observed_at);
      CREATE TABLE IF NOT EXISTS quarter_updates (game_id TEXT NOT NULL, quarter INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(game_id, quarter));`);
    // Upgrade pre-milestone deployments without losing posting history.
    const columns = this.db.prepare('PRAGMA table_info(posts)').all();
    if (!columns.some((column) => column.name === 'milestone')) this.db.exec('ALTER TABLE posts ADD COLUMN milestone REAL NOT NULL DEFAULT 0');
    this.db.prepare('INSERT OR IGNORE INTO settings VALUES (?, ?)').run('mode', mode);
    if (this.setting('mode') !== mode) {
      this.db.close();
      throw new Error('Database mode mismatch: live and dry-run must use separate databases');
    }
  }
  // Verified standalone posts made while the production scoreboard was down.
  // Never overwrite a delivery in progress or an existing receipt.
  importOutageReceipts() {
    if (this.setting('mode') !== 'live') return;
    const insert = this.db.prepare(`INSERT INTO posts (key,game_id,kind,text,probability,created_at,status,tweet_id)
      VALUES (?, '401873128', ?, ?, ?, ?, 'sent', ?) ON CONFLICT(key) DO NOTHING`);
    insert.run('401873128:overtime', 'overtime', "🚨🚨🚨 NUCLEAR TieWatch 🇹🇭⌚️ ‼️\n\nRavens 13 - Steelers 13 with 0:03 left in OT.\n\nOur model gave a tie a 7.05% chance entering OT. Both teams punted. Now we're rooting for the clock. ⏳\n\n#BALvsPIT #TieWon", -1, 1797802638867, '2134765109868106224');
    insert.run('401873128:final', 'final', "🇹🇼🇹🇼🇹🇼 TIEWON DELIVERED!!! 🇹🇼🇹🇼🇹🇼\n\nRavens 13 - Steelers 13 | FINAL / OT\n\nThree OT punts. One last incompletion. After 70 minutes of AFC North football... NOBODY WINS. WE DO. 🎉🇹🇼🇹🇼🇹🇼\n\nJust a 7.05% shot at the start of OT!\n\n#BALvsPIT #TieWon", 1, 1797802734483, '2134765510910697693');
  }
  savePregame(lines: PregameLine[]) {
    for (const line of lines) this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(`pregame:${line.gameId}`,JSON.stringify(line));
  }
  pregame(gameId: string): PregameLine | undefined {
    const value=this.setting(`pregame:${gameId}`); return value ? JSON.parse(value) : undefined;
  }
  close() { this.db.close(); }
  setting(key: string) {
    return (this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined)?.value;
  }
  pauseUntil(time: number) {
    this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('pause_until', String(time));
  }
  blocked(now: number) {
    return Number(this.setting('pause_until') || 0) > now
      || Boolean(this.db.prepare("SELECT key FROM posts WHERE status IN ('sending', 'uncertain') LIMIT 1").get());
  }
  gameHistory(gameId: string): GameHistory {
    const rows = this.db.prepare("SELECT kind, milestone, tweet_id FROM posts WHERE game_id=? AND status='sent' ORDER BY created_at, rowid").all(gameId);
    const history: GameHistory = { ...EMPTY_HISTORY };
    for (const row of rows) {
      history.followed = true;
      if (row.kind === 'q4_threshold') history.q4Milestone = Math.max(history.q4Milestone, Number(row.milestone));
      if (row.kind === 'ot_threshold' || row.kind === 'overtime') history.otMilestone = Math.max(history.otMilestone, Number(row.milestone));
      if (row.kind === 'overtime') history.overtimeAnnounced = true;
      if (row.kind === 'kickoff') history.kickoffAnnounced = true;
      if (row.kind === 'halftime') history.halftimeAnnounced = true;
      if (row.kind === 'final') history.finalized = true;
      if (row.tweet_id && /^\d+$/.test(String(row.tweet_id))) history.lastTweetId = String(row.tweet_id);
    }
    const update = this.db.prepare(`SELECT q.payload FROM quarter_updates q WHERE q.game_id=?
      AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.key = q.game_id || CASE WHEN q.quarter=2 THEN ':halftime' ELSE ':quarter:' || q.quarter END AND p.status='sent')
      ORDER BY q.quarter LIMIT 1`).get(gameId);
    if (update) history.quarterUpdate = JSON.parse(String(update.payload));
    // Only live forecasts: exclude known final outcomes and OT's automatic 100%.
    const peaks = this.db.prepare(`SELECT COUNT(*) AS observed,
      MAX(CASE WHEN json_type(payload, '$.probabilities.finalTie') IN ('real','integer') THEN json_extract(payload, '$.probabilities.finalTie') END) AS tie,
      MAX(CASE WHEN json_extract(payload, '$.game.quarter')<=4 AND json_type(payload, '$.probabilities.overtime') IN ('real','integer') THEN json_extract(payload, '$.probabilities.overtime') END) AS ot
      FROM snapshots WHERE json_extract(payload, '$.gameId')=?
      AND json_extract(payload, '$.origin')='live' AND json_extract(payload, '$.game.isLive')=1`).get(gameId);
    history.followed ||= Number(peaks?.observed ?? 0) > 0;
    history.peakTie = peaks?.tie == null ? null : Number(peaks.tie);
    history.peakOvertime = peaks?.ot == null ? null : Number(peaks.ot);
    return history;
  }
  observe(game: BotGame, probabilities: Probabilities, now: number) {
    if (game.source !== 'live') return;
    const previous = this.db.prepare("SELECT payload FROM snapshots WHERE json_extract(payload, '$.gameId')=? ORDER BY observed_at DESC, rowid DESC LIMIT 1").get(game.id);
    const update = quarterUpdate(game, probabilities, previous ? JSON.parse(String(previous.payload)).game : undefined);
    if (update) this.db.prepare('INSERT OR IGNORE INTO quarter_updates VALUES (?, ?, ?)').run(game.id, update.quarter, JSON.stringify(update));
    const probability = game.quarter > 4 ? probabilities.finalTie : probabilities.overtime;
    this.db.prepare(`INSERT INTO observations VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(game_id) DO UPDATE SET observed_at=excluded.observed_at, phase=excluded.phase,
      probability=excluded.probability, state=excluded.state`).run(game.id, now,
        !game.isLive ? 'final' : game.quarter > 4 ? 'final_tie' : 'overtime', probability, JSON.stringify(game));
    const sample = snapshot(game, probabilities, now);
    this.db.prepare('INSERT OR IGNORE INTO snapshots (id, observed_at, payload) VALUES (?, ?, ?)').run(sample.id, now, JSON.stringify(sample));
  }
  pendingSnapshots(): Snapshot[] {
    return this.db.prepare('SELECT payload FROM snapshots WHERE uploaded=0 ORDER BY observed_at LIMIT 100').all().map(row => JSON.parse(String(row.payload)));
  }
  uploaded(ids: string[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try { for (const id of ids) this.db.prepare('UPDATE snapshots SET uploaded=1 WHERE id=?').run(id); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  observations() { return this.db.prepare('SELECT * FROM observations ORDER BY observed_at DESC LIMIT 50').all(); }
  claim(post: Post, config: BotConfig, now: number) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claim = () => {
        if (this.blocked(now)) return false;
        const history = this.gameHistory(post.gameId);
        if (history.finalized) return false;
        if (post.kind === 'q4_threshold' && (history.overtimeAnnounced || history.q4Milestone >= (post.milestone ?? 0))) return false;
        if (post.kind === 'ot_threshold' && history.otMilestone >= (post.milestone ?? 0)) return false;
        if (post.kind === 'overtime' && history.overtimeAnnounced) return false;
        if (post.kind === 'halftime' && history.halftimeAnnounced) return false;
        // Outcome alerts have reserved access: forecast volume must never suppress OT/finals.
        if (!['kickoff', 'quarter', 'halftime', 'overtime', 'final'].includes(post.kind)) {
          const dayStart = Math.floor(now / 86400_000) * 86400_000;
          const daily = Number(this.db.prepare("SELECT COUNT(*) AS n FROM posts WHERE created_at>=? AND status!='rejected' AND kind NOT IN ('kickoff','quarter','halftime','overtime','final')").get(dayStart)!.n);
          if (daily >= config.maxForecastsPerDay) return false;
        }
        // Preserve receipt history for deduplication, but publish standalone posts.
        post.replyTo = undefined;
        const inserted = this.db.prepare(`INSERT INTO posts (key, game_id, kind, text, probability, created_at, status, milestone)
          VALUES (?, ?, ?, ?, ?, ?, 'sending', ?) ON CONFLICT(key) DO UPDATE SET status='sending', created_at=excluded.created_at,
          text=excluded.text, probability=excluded.probability, milestone=excluded.milestone, error=NULL
          WHERE posts.status='rejected'`).run(post.key, post.gameId, post.kind, post.text, post.probability ?? -1, now, post.milestone ?? 0);
        return inserted.changes === 1;
      };
      const result = claim();
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  sent(key: string, tweetId: string) {
    this.db.prepare("UPDATE posts SET status='sent', tweet_id=?, error=NULL WHERE key=?").run(tweetId, key);
  }
  failed(key: string, status: 'uncertain' | 'rejected', error: string) {
    this.db.prepare('UPDATE posts SET status=?, error=? WHERE key=?').run(status, error, key);
  }
  sentPost(key: string) {
    return this.db.prepare("SELECT tweet_id FROM posts WHERE key=? AND status='sent'").get(key);
  }
  history() {
    return this.db.prepare('SELECT key, kind, milestone, status, text, tweet_id, error, created_at FROM posts ORDER BY created_at DESC LIMIT 50').all();
  }
  resolve(key: string, result: string) {
    if (result !== 'not-sent' && !/^\d+$/.test(result)) throw new Error('Resolution must be an X post ID or not-sent');
    const row = this.db.prepare("SELECT status FROM posts WHERE key=? AND status IN ('sending','uncertain')").get(key);
    if (!row) throw new Error('No unresolved post with this key');
    if (result === 'not-sent') this.failed(key, 'rejected', 'Operator confirmed no post was published');
    else this.sent(key, result);
  }
}
