'use strict';
// СВОЯ ИГРА — фановая викторина для вечера с друзьями.
// Сервер без зависимостей: статика + long-polling API (работает через любой прокси).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const PUB = path.join(__dirname, 'public');
const MAX_BODY = 1024 * 1024;
const POLL_MS = 25000;          // долгий опрос: держим ответ до смены состояния
const IDLE_MS = 6 * 3600 * 1000; // комната живёт 6 часов без активности
const SEEN_MS = 60000;          // нет запросов столько — игрок «не в сети»

// ---------------------------------------------------------------- утилиты
function clampStr(v, max) {
  return typeof v === 'string' ? v.replace(/\r\n/g, '\n').slice(0, max) : '';
}
function makeId() { return crypto.randomBytes(8).toString('hex'); }
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() {
  const b = crypto.randomBytes(4);
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return s;
}

// ---------------------------------------------------------------- пакет вопросов
function sanitizePackage(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('Ожидался JSON-объект');
  const cats = Array.isArray(raw.categories) ? raw.categories : [];
  if (cats.length < 1 || cats.length > 12) throw new Error('Нужно от 1 до 12 категорий');
  const out = [];
  for (const c of cats) {
    if (!c || typeof c !== 'object') throw new Error('Плохая категория');
    const title = clampStr(c.title || '', 60).trim();
    const qs = Array.isArray(c.questions) ? c.questions : [];
    if (!title) throw new Error('У категории нет названия');
    if (qs.length < 1 || qs.length > 12) throw new Error(`Категория «${title}»: от 1 до 12 вопросов`);
    const questions = qs.map((q, i) => ({
      value: Math.max(0, Math.min(100000, Math.round(Number(q && q.value) || (i + 1) * 100))),
      q: clampStr(q && q.q, 4000).trim(),
      a: clampStr(q && q.a, 1500).trim(),
      img: q && typeof q.img === 'string' && /^https?:\/\//.test(q.img) ? q.img.slice(0, 500) : null,
    }));
    if (questions.some(x => !x.q)) throw new Error(`Категория «${title}»: у всех вопросов должен быть текст`);
    out.push({ title, questions });
  }
  let final = null;
  if (raw.final && typeof raw.final === 'object' && clampStr(raw.final.q, 4000).trim()) {
    final = {
      category: clampStr(raw.final.category || 'ФИНАЛ', 60).trim() || 'ФИНАЛ',
      q: clampStr(raw.final.q, 4000).trim(),
      a: clampStr(raw.final.a, 1500).trim(),
    };
  }
  return { title: clampStr(raw.title || 'Пакет вопросов', 80).trim() || 'Пакет вопросов', categories: out, final };
}

const DEFAULT_PACKAGE = (() => {
  try {
    return sanitizePackage(JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8')));
  } catch (e) {
    console.error('questions.json:', e.message);
    return {
      title: 'Пакет по умолчанию',
      categories: [{ title: 'ТЕМА', questions: [{ value: 100, q: 'Вопрос?', a: 'Ответ', img: null }] }],
      final: null,
    };
  }
})();

// ---------------------------------------------------------------- комнаты
const rooms = new Map(); // code -> room

function newBoard(pkg) {
  return pkg.categories.map(c => ({
    title: c.title,
    cells: c.questions.map(q => ({ value: q.value, q: q.q, a: q.a, img: q.img, used: false })),
  }));
}

function createRoom() {
  let code;
  do { code = makeCode(); } while (rooms.has(code));
  const room = {
    code,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    version: 0,
    pkg: DEFAULT_PACKAGE,
    board: newBoard(DEFAULT_PACKAGE),
    final: DEFAULT_PACKAGE.final,
    phase: 'lobby', // lobby | playing | question | final_wager | final_answer | final_reveal | ended
    host: { id: makeId(), connected: false, lastSeen: 0 },
    players: [],    // {id, name, emoji, score, connected, lastSeen}
    current: null,  // {c, i}
    queue: [],      // id игроков в порядке нажатия
    answering: null,
    out: [],        // кто уже ошибся в этом вопросе
    verdict: null,  // {type:'correct'|'wrong', at, delta, name}
    revealed: false,
    timer: null,    // {endsAt, dur}
    finalState: null, // {stage:'wager'|'question'|'reveal', wagers:{}, answers:{}, verdicts:{}}
    waiters: new Set(),
  };
  rooms.set(code, room);
  return room;
}

function findRoom(code) {
  if (!code) return null;
  return rooms.get(String(code).toUpperCase().trim()) || null;
}

function touch(room) { room.lastActivity = Date.now(); }

function bump(room) {
  room.version++;
  touch(room);
  for (const w of [...room.waiters]) {
    room.waiters.delete(w);
    clearTimeout(w.t);
    try { sendState(w.res, w.ctx, room); } catch (e) { /* соединение закрыто */ }
  }
}

function playerById(room, id) { return room.players.find(p => p.id === id) || null; }

function allUsed(room) {
  return room.board.every(c => c.cells.every(x => x.used));
}

function resetGame(room) {
  room.board = newBoard(room.pkg);
  room.phase = 'lobby';
  room.current = null;
  room.queue = [];
  room.answering = null;
  room.out = [];
  room.verdict = null;
  room.revealed = false;
  room.timer = null;
  room.finalState = null;
  for (const p of room.players) p.score = 0;
}

// ---------------------------------------------------------------- представление состояния
function viewFor(room, ctx) {
  const role = ctx.role; // 'host' | 'player'
  const me = role === 'host' ? room.host : playerById(room, ctx.pid);

  const players = room.players.map(p => ({
    id: p.id, name: p.name, emoji: p.emoji, score: p.score,
    connected: p.connected, out: room.out.includes(p.id),
    inQueue: room.queue.indexOf(p.id),
  }));

  const board = room.board.map((cat, ci) => ({
    title: cat.title,
    cells: cat.cells.map((cell, i) => {
      const cur = !!room.current && room.current.c === ci && room.current.i === i;
      return {
        value: cell.value,
        used: cell.used,
        current: cur,
        q: cur ? cell.q : null,
        img: cur ? cell.img : null,
        a: cur && (room.revealed || role === 'host') ? cell.a : null,
      };
    }),
  }));

  let final = null;
  if (room.final) {
    const st = room.finalState;
    const stage = st ? st.stage : null;
    const showAll = stage === 'reveal'; // данные финала раскрыты всем
    final = {
      category: room.final.category,
      // вопрос финала: ведущий видит всегда, игроки — со второго этапа
      q: role === 'host' || (stage && stage !== 'wager') ? room.final.q : null,
      a: role === 'host' || showAll ? room.final.a : null,
      stage,
      // до раскрытия — только факт отправки, сами данные скрыты
      submitted: st ? {
        wagers: room.players.map(p => st.wagers[p.id] !== undefined),
        answers: room.players.map(p => st.answers[p.id] !== undefined),
      } : null,
      wagers: showAll ? st.wagers : null,
      answers: showAll ? st.answers : null,
      verdicts: showAll ? st.verdicts : null,
      myWager: st && st.wagers[ctx.pid] !== undefined ? st.wagers[ctx.pid] : null,
      myAnswer: st && st.answers[ctx.pid] !== undefined ? st.answers[ctx.pid] : null,
    };
  }

  return {
    v: room.version,
    srv: Date.now(),
    code: room.code,
    phase: room.phase,
    role,
    me: me ? { id: me.id, name: me.name || null, emoji: me.emoji || null, score: me.score || 0, connected: true } : null,
    hostConnected: room.host.connected,
    pkgTitle: room.pkg.title,
    players,
    board,
    allUsed: allUsed(room),
    current: room.current,
    queue: room.queue.slice(),
    answering: room.answering,
    verdict: room.verdict,
    revealed: room.revealed,
    timer: room.timer,
    final,
  };
}

function sendState(res, ctx, room) {
  if (!room) { json(res, 404, { error: 'not_found', message: 'Игра не найдена' }); return; }
  json(res, 200, viewFor(room, ctx));
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// ---------------------------------------------------------------- действия
function actionError(res, message, code) { json(res, code || 400, { error: 'bad', message }); }

function handleAction(body, res) {
  const type = body && body.type;
  const pid = body && body.pid;

  if (type === 'create') {
    const room = createRoom();
    room.host.connected = true;
    room.host.lastSeen = Date.now();
    const ctx = { role: 'host', pid: room.host.id };
    bump(room);
    return sendState(res, ctx, room);
  }

  const room = findRoom(body.room);
  if (!room) return actionError(res, 'Игра не найдена — проверьте код', 404);

  const isHost = !!pid && room.host.id === pid;
  const player = !isHost ? playerById(room, pid) : null;
  if (!isHost && !player) {
    if (type === 'join') return doJoin(room, body, res);
    return actionError(res, 'Вы не в этой игре', 401);
  }
  const ctx = isHost ? { role: 'host', pid: room.host.id } : { role: 'player', pid: player.id };
  const p = isHost ? room.host : player;
  p.lastSeen = Date.now();
  p.connected = true;

  switch (type) {
    case 'resume':
      return sendState(res, ctx, room);

    case 'join': // уже известный pid — обновляем имя/аватар
      if (!isHost) {
        player.name = clampStr(body.name, 24).trim() || player.name;
        player.emoji = clampStr(body.emoji, 8).trim() || player.emoji;
      }
      bump(room);
      return sendState(res, ctx, room);

    case 'import': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'lobby') return actionError(res, 'Импорт доступен только в лобби');
      let pkg;
      try { pkg = sanitizePackage(body.data); }
      catch (e) { return actionError(res, 'Пакет не принят: ' + e.message); }
      room.pkg = pkg;
      room.board = newBoard(pkg);
      room.final = pkg.final;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'start': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'lobby') return actionError(res, 'Игра уже идёт');
      resetGame(room);
      room.phase = 'playing';
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'pick': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'playing') return actionError(res, 'Сейчас не время выбирать вопрос');
      const c = Number(body.c), i = Number(body.i);
      const cell = room.board[c] && room.board[c].cells[i];
      if (!cell || cell.used) return actionError(res, 'Этот вопрос уже взят');
      room.current = { c, i };
      room.phase = 'question';
      room.queue = [];
      room.answering = null;
      room.out = [];
      room.verdict = null;
      room.revealed = false;
      room.timer = null;
      room.answerAt = 0;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'buzz': {
      if (isHost) return actionError(res, 'Ведущий не берёт');
      if (room.phase !== 'question' || !room.current) return actionError(res, 'Сейчас нет открытого вопроса');
      if (room.revealed || room.verdict && room.verdict.type === 'correct') return actionError(res, 'Ответ уже показан');
      if (room.out.includes(player.id)) return actionError(res, 'Вы уже отвечали в этом вопросе');
      if (room.queue.includes(player.id)) return sendState(res, ctx, room); // повторное нажатие — ок
      room.queue.push(player.id);
      if (!room.answering) room.answering = player.id;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'answer': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'question' || !room.current) return actionError(res, 'Нет открытого вопроса');
      if (room.verdict && room.verdict.type === 'correct') return actionError(res, 'Ответ уже засчитан — нажмите «К доске»');
      // защита от двойного клика: второй клик в течение 450 мс игнорируем
      if (room.answerAt && Date.now() - room.answerAt < 450) return sendState(res, ctx, room);
      const answering = room.queue[0];
      if (!answering) return actionError(res, 'Никто не нажал «Беру»');
      const ap = playerById(room, answering);
      const cell = room.board[room.current.c].cells[room.current.i];
      const correct = !!body.correct;
      if (correct) {
        ap.score += cell.value;
        room.verdict = { type: 'correct', at: Date.now(), delta: cell.value, name: ap.name, id: ap.id };
      } else {
        ap.score -= cell.value;
        room.verdict = { type: 'wrong', at: Date.now(), delta: -cell.value, name: ap.name, id: ap.id };
        room.out.push(ap.id);
        room.queue.shift();
        room.answering = room.queue[0] || null;
      }
      room.answerAt = Date.now();
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'reveal': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'question') return actionError(res, 'Нет открытого вопроса');
      room.revealed = true;
      room.timer = null;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'close': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'question' || !room.current) return actionError(res, 'Нет открытого вопроса');
      room.board[room.current.c].cells[room.current.i].used = true;
      room.current = null;
      room.phase = 'playing';
      room.queue = [];
      room.answering = null;
      room.out = [];
      room.verdict = null;
      room.revealed = false;
      room.timer = null;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'queue_reset': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      room.queue = [];
      room.answering = null;
      room.out = [];
      room.verdict = null;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'timer': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'question') return actionError(res, 'Таймер только на вопросе');
      if (body.on) {
        const dur = Math.max(5, Math.min(600, Number(body.secs) || 60));
        room.timer = { endsAt: Date.now() + dur * 1000, dur };
      } else {
        room.timer = null;
      }
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'final_start': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'playing' || !allUsed(room)) return actionError(res, 'Сначала закройте все вопросы доски');
      const fq = clampStr(body.q, 4000).trim();
      if (fq) {
        const fin = {
          category: clampStr(body.category, 60).trim() || 'ФИНАЛ',
          q: fq,
          a: clampStr(body.a, 1500).trim(),
        };
        room.final = fin;
        room.pkg = { ...room.pkg, final: fin };
      }
      if (!room.final) return actionError(res, 'Добавьте вопрос финала');
      room.finalState = { stage: 'wager', wagers: {}, answers: {}, verdicts: {} };
      room.phase = 'final_wager';
      room.timer = null;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'wager': {
      if (room.phase !== 'final_wager' || !room.finalState) return actionError(res, 'Сейчас не время ставок');
      const st = room.finalState;
      if (st.wagers[player.id] !== undefined) return actionError(res, 'Ставка уже принята');
      const n = Math.max(0, Math.min(player.score, Math.round(Number(body.n) || 0)));
      st.wagers[player.id] = n;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'final_next': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (!room.finalState) return actionError(res, 'Финал не начат');
      if (room.finalState.stage === 'wager') {
        room.finalState.stage = 'question';
        room.phase = 'final_answer';
      } else if (room.finalState.stage === 'question') {
        room.finalState.stage = 'reveal';
        room.phase = 'final_reveal';
      } else return actionError(res, 'Финал уже раскрыт');
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'final_answer': {
      if (room.phase !== 'final_answer' || !room.finalState) return actionError(res, 'Сейчас не время ответов');
      const st = room.finalState;
      st.answers[player.id] = clampStr(body.text, 500).trim();
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'final_verdict': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (!room.finalState || room.finalState.stage !== 'reveal') return actionError(res, 'Ответы ещё не показаны');
      const st = room.finalState;
      const target = playerById(room, body.target);
      if (!target) return actionError(res, 'Игрок не найден');
      const wager = st.wagers[target.id] || 0;
      const prev = st.verdicts[target.id];
      if (prev) target.score -= (prev === 'correct' ? wager : -wager);
      const next = body.correct ? 'correct' : 'wrong';
      if (prev === next) delete st.verdicts[target.id];
      else { st.verdicts[target.id] = next; target.score += (next === 'correct' ? wager : -wager); }
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'end': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'playing') return actionError(res, 'Завершить игру можно во время игры');
      room.phase = 'ended';
      room.current = null;
      room.timer = null;
      room.finalState = null;
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'final_done': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      if (room.phase !== 'final_reveal') return actionError(res, 'Финал ещё не раскрыт');
      room.phase = 'ended';
      room.finalState.stage = 'done';
      bump(room);
      return sendState(res, ctx, room);
    }

    case 'restart': {
      if (!isHost) return actionError(res, 'Только ведущий', 401);
      resetGame(room);
      bump(room);
      return sendState(res, ctx, room);
    }

    default:
      return actionError(res, 'Неизвестное действие');
  }
}

function doJoin(room, body, res) {
  if (room.phase === 'ended') return actionError(res, 'Игра уже завершена');
  const name = clampStr(body.name, 24).trim();
  const emoji = clampStr(body.emoji, 8).trim() || '🙂';
  if (!name) return actionError(res, 'Введите имя');
  if (room.players.length >= 14) return actionError(res, 'Комната полная (максимум 14)');
  const p = {
    id: makeId(), name, emoji,
    score: 0, connected: true, lastSeen: Date.now(),
  };
  room.players.push(p);
  const ctx = { role: 'player', pid: p.id };
  bump(room);
  return sendState(res, ctx, room);
}

// ---------------------------------------------------------------- HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, urlPath) {
  let rel = urlPath;
  if (rel === '/') rel = '/index.html';
  if (rel === '/host') rel = '/host.html';
  if (rel === '/play') rel = '/play.html';
  const full = path.normalize(path.join(PUB, rel));
  if (!full.startsWith(PUB)) { res.writeHead(403); res.end(); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404'); return; }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const room = findRoom(url.searchParams.get('room'));
      const pid = url.searchParams.get('pid');
      if (!room) return sendState(res, null, null);
      const isHost = room.host.id === pid;
      const player = playerById(room, pid);
      if (!isHost && !player) return json(res, 401, { error: 'unknown_pid', message: 'Вы не в этой игре' });
      const ctx = isHost ? { role: 'host', pid: room.host.id } : { role: 'player', pid };
      const p = isHost ? room.host : player;
      p.lastSeen = Date.now();
      p.connected = true;
      touch(room);
      const since = Number(url.searchParams.get('v'));
      if (Number.isFinite(since) && since === room.version) {
        const entry = { res, ctx, t: null };
        entry.t = setTimeout(() => {
          if (room.waiters.delete(entry)) sendState(res, ctx, room);
        }, POLL_MS);
        req.on('close', () => {
          clearTimeout(entry.t);
          room.waiters.delete(entry);
        });
        room.waiters.add(entry);
        return;
      }
      return sendState(res, ctx, room);
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw || '{}'); } catch { return actionError(res, 'Некорректный запрос'); }
      return handleAction(body, res);
    }

    if (req.method === 'GET') return serveStatic(req, res, url.pathname);
    res.writeHead(405); res.end();
  } catch (e) {
    console.error(e);
    try { actionError(res, 'Ошибка сервера', 500); } catch (_) {}
  }
});

// активность/онлайн + уборка старых комнат
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    for (const pl of room.players) {
      const was = pl.connected;
      pl.connected = now - (pl.lastSeen || 0) < SEEN_MS;
      if (was !== pl.connected) bump(room);
    }
    const wasH = room.host.connected;
    room.host.connected = now - (room.host.lastSeen || 0) < SEEN_MS;
    if (wasH !== room.host.connected) bump(room);
    if (now - room.lastActivity > IDLE_MS) {
      for (const w of room.waiters) { clearTimeout(w.t); try { w.res.end(); } catch (_) {} }
      rooms.delete(code);
    }
  }
}, 20000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`СВОЯ ИГРА — сервер запущен на http://0.0.0.0:${PORT}`);
  console.log(`Пакет по умолчанию: «${DEFAULT_PACKAGE.title}» (${DEFAULT_PACKAGE.categories.length} категорий)`);
});
