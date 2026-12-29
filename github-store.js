'use strict';
/* Хранилище таблицы лидеров в отдельном GitHub-репозитории.
   - при старте сервер читает файл с таблицей из репозитория;
   - изменения копятся в памяти и записываются коммитом не чаще раза в debounceMs;
   - при конфликте версий (файл изменили снаружи) данные сливаются: берётся максимум киллов. */
function createGithubStore(opts) {
  const {
    token, repo, branch = 'main', file = 'leaderboard.json',
    apiUrl = 'https://api.github.com', debounceMs = 10000,
    nameKey, NameTakenError, topN = 50
  } = opts;

  const base = `${apiUrl}/repos/${repo}`;
  const fileUrl = `${base}/contents/${file.split('/').map(encodeURIComponent).join('/')}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'tank-battle-leaderboard'
  };
  const gh = (url, init = {}) => fetch(url, { ...init, headers: { ...headers, ...(init.headers || {}) } });

  let players = {};          // id -> { name, kills, t }
  let sha = null;            // версия файла в репозитории
  let loaded = false;        // пока не прочитали файл — писать в репозиторий нельзя (иначе затрём данные)
  let dirty = false;
  let timer = null;
  let writing = null;
  const deleted = new Set(); // игроки, удалённые в этой сессии (чтобы слияние не вернуло их)

  const decode = (b64) => Buffer.from(b64, 'base64').toString('utf8');

  function sanitize(raw) {
    const out = {};
    for (const [id, p] of Object.entries(raw || {})) {
      if (!p || typeof p.name !== 'string') continue;
      const kills = Number(p.kills);
      if (!Number.isFinite(kills) || kills < 0) continue;
      out[id] = { name: p.name, kills: Math.floor(kills), t: Number(p.t) || Date.now() };
    }
    return out;
  }

  async function fetchRemote() {
    const r = await gh(`${fileUrl}?ref=${encodeURIComponent(branch)}`);
    if (r.status === 404) {
      const repoCheck = await gh(base);
      if (!repoCheck.ok) throw new Error(`репозиторий ${repo} не найден или у токена нет доступа (HTTP ${repoCheck.status})`);
      return { players: {}, sha: null };   // репозиторий есть, файла ещё нет — создадим при первой записи
    }
    if (!r.ok) throw new Error(`чтение из GitHub не удалось: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    let text;
    if (j.content && j.encoding === 'base64') text = decode(j.content);
    else {   // файл больше 1 МБ: контент берём через blob API
      const b = await gh(`${base}/git/blobs/${j.sha}`);
      if (!b.ok) throw new Error(`чтение blob не удалось: HTTP ${b.status}`);
      text = decode((await b.json()).content);
    }
    let data;
    try { data = JSON.parse(text || '{}'); } catch (e) { throw new Error(`файл ${file} в репозитории — не корректный JSON`); }
    return { players: sanitize(data && data.players), sha: j.sha };
  }

  function merge(remote) {
    for (const [id, p] of Object.entries(remote)) {
      if (deleted.has(id)) continue;
      const cur = players[id];
      if (!cur) players[id] = p;
      else cur.kills = Math.max(cur.kills, p.kills);
    }
  }

  function schedule(ms = debounceMs) {
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, ms);
  }

  function flush() {
    if (!loaded) return Promise.resolve();
    if (writing) return writing;
    if (timer) { clearTimeout(timer); timer = null; }
    writing = (async () => {
      let attempts = 0;
      while (dirty && attempts < 5) {
        attempts++;
        dirty = false;
        const body = {
          message: 'Update leaderboard',
          content: Buffer.from(JSON.stringify({ players }, null, 1), 'utf8').toString('base64'),
          branch
        };
        if (sha) body.sha = sha;
        try {
          const r = await gh(fileUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          if (r.ok) { sha = (await r.json()).content.sha; continue; }
          if (r.status === 409 || r.status === 422) {          // версия файла устарела — сливаем и пробуем снова
            const remote = await fetchRemote();
            merge(remote.players); sha = remote.sha; dirty = true; continue;
          }
          throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
        } catch (e) {
          console.error('GitHub: запись таблицы не удалась:', e.message);
          dirty = true; schedule(30000); break;                 // данные остаются в памяти, повторим позже
        }
      }
      if (dirty && attempts >= 5) schedule(30000);
    })().finally(() => { writing = null; });
    return writing;
  }

  return {
    async init() {
      let lastErr;
      for (let i = 0; i < 3; i++) {
        try {
          const remote = await fetchRemote();
          players = remote.players; sha = remote.sha; loaded = true;
          console.log(`Storage: GitHub ${repo}/${file} (${branch}), игроков загружено: ${Object.keys(players).length}`);
          return;
        } catch (e) { lastErr = e; await new Promise(r => setTimeout(r, 2000 * (i + 1))); }
      }
      throw lastErr;
    },
    async submit(id, name, kills) {
      const key = nameKey(name);
      if (Object.entries(players).some(([pid, p]) => pid !== id && nameKey(p.name) === key)) throw new NameTakenError();
      const cur = players[id];
      const newKills = Math.max(cur ? cur.kills : 0, kills);
      if (cur && cur.name === name && cur.kills === newKills) return;   // ничего не изменилось — не пишем в GitHub
      players[id] = { name, kills: newKills, t: cur ? cur.t : Date.now() };
      deleted.delete(id);
      dirty = true; schedule();
    },
    async remove(id) {
      if (!players[id]) return;
      delete players[id]; deleted.add(id);
      dirty = true; schedule();
    },
    async top() {
      return Object.entries(players)
        .filter(([, p]) => p.kills > 0)
        .sort((a, b) => b[1].kills - a[1].kills || a[1].t - b[1].t)
        .slice(0, topN)
        .map(([id, p]) => ({ id, name: p.name, kills: p.kills }));
    },
    flush
  };
}
module.exports = { createGithubStore };
