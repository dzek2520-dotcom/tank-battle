'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'leaderboard.json');
const MAX_KILLS = 10000000;   // верхний предел суммарных киллов (защита от мусора)
const TOP_N = 50;

/* Ключ ника: без регистра и пробелов, чтобы "Player 190" и "player190" считались одним ником */
function nameKey(name) {
  return name.normalize('NFKC').toLowerCase().replace(/[\s\u200b-\u200f\u2060\ufeff]/g, '');
}
class NameTakenError extends Error {}

/* ---------- Хранилище: Postgres (если задан DATABASE_URL), иначе JSON-файл ---------- */
let store;
if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO) {
  // Таблица хранится в отдельном (лучше приватном) репозитории GitHub
  const { createGithubStore } = require('./github-store');
  store = createGithubStore({
    token: process.env.GITHUB_TOKEN,
    repo: process.env.GITHUB_REPO,
    branch: process.env.GITHUB_BRANCH || 'main',
    file: process.env.GITHUB_FILE || 'leaderboard.json',
    apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com',
    debounceMs: Number(process.env.GITHUB_WRITE_DELAY_MS) || 10000,
    nameKey, NameTakenError, topN: TOP_N
  });
} else if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false }
  });
  store = {
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS players (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kills INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await pool.query('ALTER TABLE players ADD COLUMN IF NOT EXISTS name_key TEXT');
      const old = await pool.query('SELECT id, name FROM players WHERE name_key IS NULL');
      for (const r of old.rows) {   // заполняем ключи у старых записей; дубли получают суффикс
        try { await pool.query('UPDATE players SET name_key = $1 WHERE id = $2', [nameKey(r.name), r.id]); }
        catch (e) { await pool.query('UPDATE players SET name_key = $1 WHERE id = $2', [nameKey(r.name) + '#' + r.id, r.id]); }
      }
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS players_name_key_idx ON players (name_key)');
    },
    async submit(id, name, kills) {
      try {
        await pool.query(
          `INSERT INTO players (id, name, name_key, kills) VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, name_key = EXCLUDED.name_key,
             kills = GREATEST(players.kills, EXCLUDED.kills), updated_at = now()`,
          [id, name, nameKey(name), kills]);
      } catch (e) { if (e.code === '23505') throw new NameTakenError(); throw e; }
    },
    async remove(id) { await pool.query('DELETE FROM players WHERE id = $1', [id]); },
    async top() {
      const r = await pool.query('SELECT id, name, kills FROM players WHERE kills > 0 ORDER BY kills DESC, updated_at ASC LIMIT $1', [TOP_N]);
      return r.rows;
    }
  };
  console.log('Storage: PostgreSQL');
} else {
  let players = {};
  let writing = Promise.resolve();
  store = {
    async init() {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      try { players = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { players = {}; }
    },
    async submit(id, name, kills) {
      const key = nameKey(name);
      if (Object.entries(players).some(([pid, p]) => pid !== id && nameKey(p.name) === key)) throw new NameTakenError();
      const cur = players[id];
      players[id] = { name, kills: Math.max(cur ? cur.kills : 0, kills), t: cur ? cur.t : Date.now() };
      const snapshot = JSON.stringify(players);
      writing = writing.then(() => fs.promises.writeFile(DATA_FILE + '.tmp', snapshot)
        .then(() => fs.promises.rename(DATA_FILE + '.tmp', DATA_FILE))).catch(e => console.error('write failed', e));
      await writing;
    },
    async remove(id) {
      delete players[id];
      const snapshot = JSON.stringify(players);
      writing = writing.then(() => fs.promises.writeFile(DATA_FILE + '.tmp', snapshot)
        .then(() => fs.promises.rename(DATA_FILE + '.tmp', DATA_FILE))).catch(e => console.error('write failed', e));
      await writing;
    },
    async top() {
      return Object.entries(players)
        .filter(([, p]) => p.kills > 0)
        .sort((a, b) => b[1].kills - a[1].kills || a[1].t - b[1].t)
        .slice(0, TOP_N)
        .map(([id, p]) => ({ id, name: p.name, kills: p.kills }));
    }
  };
  console.log('Storage: JSON file at ' + DATA_FILE);
}

/* ---------- Простейший лимит запросов (по IP) ---------- */
const hits = new Map();
function rateLimit(max, windowMs) {
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip;
    const rec = hits.get(key) || { n: 0, reset: now + windowMs };
    if (now > rec.reset) { rec.n = 0; rec.reset = now + windowMs; }
    rec.n++; hits.set(key, rec);
    if (rec.n > max) return res.status(429).json({ error: 'too many requests' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now > v.reset) hits.delete(k); }, 60000).unref();

/* ---------- API ---------- */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2kb' }));

app.get('/api/leaderboard', rateLimit(120, 60000), async (req, res) => {
  // id игрока секретный: наружу не отдаётся, только флаг me для своей строки
  const me = typeof req.query.id === 'string' ? req.query.id : null;
  try {
    const rows = await store.top();
    res.set('Cache-Control', 'no-store').json({ players: rows.map(r => ({ name: r.name, kills: r.kills, me: r.id === me })) });
  }
  catch (e) { console.error(e); res.status(500).json({ error: 'server error' }); }
});

app.post('/api/score', rateLimit(30, 60000), async (req, res) => {
  const { id, name, kills } = req.body || {};
  const cleanName = typeof name === 'string' ? name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 10) : '';
  const k = Number(kills);
  if (typeof id !== 'string' || !/^[\w-]{4,40}$/.test(id) || !cleanName ||
      !Number.isInteger(k) || k < 0 || k > MAX_KILLS) {
    return res.status(400).json({ error: 'invalid data' });
  }
  try { await store.submit(id, cleanName, k); res.json({ ok: true }); }
  catch (e) {
    if (e instanceof NameTakenError) return res.status(409).json({ error: 'name_taken' }); console.error(e); res.status(500).json({ error: 'server error' }); }
});

/* Сброс прогресса: удаляет игрока из таблицы, ник освобождается */
app.post('/api/reset', rateLimit(30, 60000), async (req, res) => {
  const { id } = req.body || {};
  if (typeof id !== 'string' || !/^[\w-]{4,40}$/.test(id)) return res.status(400).json({ error: 'invalid data' });
  try { await store.remove(id); res.json({ ok: true }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'server error' }); }
});

app.get('/healthz', (req, res) => res.send('ok'));

/* ---------- Статика (игра) ---------- */
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

store.init().then(() => {
  app.listen(PORT, () => console.log('Tank Battle on port ' + PORT));
}).catch(e => { console.error('Storage init failed', e); process.exit(1); });

/* При остановке/перезапуске сервиса Render досылаем несохранённые изменения в GitHub */
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    try { if (store.flush) await store.flush(); } catch (e) { console.error(e); }
    process.exit(0);
  });
}
