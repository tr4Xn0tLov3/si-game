'use strict';
/* Интеграционный тест: полный сценарий игры через HTTP API */
const BASE = process.env.BASE || 'http://127.0.0.1:3000';

let failed = 0;
function check(cond, msg) {
  if (cond) console.log('  ✓ ' + msg);
  else { console.error('  ✗ ' + msg); failed++; }
}
async function action(body) {
  const r = await fetch(BASE + '/api/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}
async function state(room, pid) {
  const r = await fetch(`${BASE}/api/state?room=${encodeURIComponent(room)}&pid=${encodeURIComponent(pid)}&v=-1`);
  return r.json();
}
function player(s, name) { return s.players.find(p => p.name === name); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  console.log('— Создание игры —');
  const host = await action({ type: 'create' });
  check(!host.error && host.role === 'host' && host.code && host.me.id, 'хост создал комнату ' + host.code);
  const H = host.me.id, room = host.code;

  console.log('— Подключение игроков —');
  const j1 = await action({ type: 'join', room, name: 'Аня', emoji: '🦊' });
  const j2 = await action({ type: 'join', room, name: 'Боря', emoji: '🤖' });
  check(!j1.error && !j2.error, 'два игрока вошли');
  const P1 = j1.me.id, P2 = j2.me.id;

  let h = await state(room, H);
  check(h.players.length === 2 && h.phase === 'lobby', 'хост видит 2 игроков в лобби');

  console.log('— Старт и выбор вопроса —');
  h = await action({ type: 'start', room, pid: H });
  check(h.phase === 'playing', 'игра началась');
  let q = await action({ type: 'pick', room, pid: H, c: 0, i: 0 });
  check(q.phase === 'question' && q.current && q.current.c === 0 && q.current.i === 0, 'вопрос открыт');
  const value = q.board[0].cells[0].value;
  check(typeof q.board[0].cells[0].q === 'string' && q.board[0].cells[0].q.length > 0, 'текст вопроса на месте');
  check(!!q.board[0].cells[0].a, 'у хоста есть ответ');

  const p1s = await state(room, P1);
  check(p1s.role === 'player', 'у игрока роль player');
  check(p1s.board[0].cells[0].a === null, 'у игрока скрыт ответ до раскрытия');

  console.log('— Очередь «Беру» —');
  const b1 = await action({ type: 'buzz', room, pid: P1 });
  const b2 = await action({ type: 'buzz', room, pid: P2 });
  const b1again = await action({ type: 'buzz', room, pid: P1 });
  check(b1.queue.length === 1 && b1.queue[0] === P1, 'Аня в очереди первой');
  check(b2.queue.length === 2 && b2.answering === P1, 'Боря второй, отвечает Аня');
  check(b1again.queue.length === 2, 'повторное нажатие не дублирует');
  const bHost = await action({ type: 'buzz', room, pid: H });
  check(!!bHost.error, 'хост не может жать «Беру»');

  console.log('— Неверный ответ —');
  let w = await action({ type: 'answer', room, pid: H, correct: false });
  check(w.verdict && w.verdict.type === 'wrong', 'вердикт «неверно»');
  check(player(w, 'Аня').score === -value, 'Аня: −' + value);
  check(w.answering === P2, 'очередь перешла к Боре');
  const bOut = await action({ type: 'buzz', room, pid: P1 });
  check(!!bOut.error, 'ошибшийся не может жать снова');

  console.log('— Верный ответ —');
  await sleep(600); // защита от двойного клика на сервере (450 мс)
  const r = await action({ type: 'answer', room, pid: H, correct: true });
  check(r.verdict.type === 'correct', 'вердикт «верно»');
  check(player(r, 'Боря').score === value, 'Боря: +' + value);

  console.log('— Раскрытие и закрытие —');
  const rv = await action({ type: 'reveal', room, pid: H });
  check(rv.revealed === true, 'ответ раскрыт');
  const p1r = await state(room, P1);
  check(!!p1r.board[0].cells[0].a, 'ответ виден игроку после раскрытия');
  const cl = await action({ type: 'close', room, pid: H });
  check(cl.phase === 'playing' && cl.board[0].cells[0].used === true, 'вопрос закрыт, ячейка занята');
  check(cl.board[0].cells[0].q === null, 'текст закрытого вопроса скрыт');

  console.log('— Таймер —');
  await action({ type: 'pick', room, pid: H, c: 0, i: 1 });
  let tm = await action({ type: 'timer', room, pid: H, on: true, secs: 30 });
  check(tm.timer && tm.timer.dur === 30, 'таймер 30с запущен');
  const p1t = await state(room, P1);
  check(!!p1t.timer, 'игрок видит таймер');
  tm = await action({ type: 'timer', room, pid: H, on: false });
  check(tm.timer === null, 'таймер остановлен');

  console.log('— Сброс очереди —');
  await action({ type: 'buzz', room, pid: P2 });
  const qr = await action({ type: 'queue_reset', room, pid: H });
  check(qr.queue.length === 0 && qr.answering === null, 'очередь сброшена');
  await action({ type: 'close', room, pid: H });

  console.log('— Защита действий —');
  const bad1 = await action({ type: 'pick', room, pid: P1, c: 0, i: 2 });
  check(!!bad1.error, 'игрок не может выбирать вопросы');
  const bad2 = await action({ type: 'close', room, pid: P2 });
  check(!!bad2.error, 'игрок не может закрывать вопросы');
  const bad3 = await action({ type: 'buzz', room, pid: 'nope' });
  check(!!bad3.error, 'чужой pid отклонён');

  console.log('— Импорт пакета —');
  await action({ type: 'restart', room, pid: H }); // в лобби
  const imp = await action({
    type: 'import', room, pid: H,
    data: {
      title: 'Тестовый',
      categories: [
        { title: 'А', questions: [{ value: 50, q: 'Q1', a: 'A1' }, { value: 100, q: 'Q2', a: 'A2' }] },
        { title: 'Б', questions: [{ value: 75, q: 'Q3', a: 'A3' }] },
      ],
      final: { category: 'Ф', q: 'FQ', a: 'FA' },
    },
  });
  check(!imp.error && imp.pkgTitle === 'Тестовый' && imp.board.length === 2, 'пакет импортирован');
  const impBad = await action({ type: 'import', room, pid: H, data: { categories: [] } });
  check(!!impBad.error, 'битый пакет отклонён');

  console.log('— Игра до конца + финал —');
  h = await action({ type: 'restart', room, pid: H });
  check(h.phase === 'lobby' && player(h, 'Аня').score === 0, 'рестарт: счёт обнулён');
  h = await action({ type: 'start', room, pid: H });
  check(h.board.length === 2 && h.board[0].cells.length === 2, 'доска из импортированного пакета');

  // первый вопрос: Аня отвечает верно → +50
  await action({ type: 'pick', room, pid: H, c: 0, i: 0 });
  await action({ type: 'buzz', room, pid: P1 });
  const sc = await action({ type: 'answer', room, pid: H, correct: true });
  check(player(sc, 'Аня').score === 50, 'Аня заработала 50');
  await action({ type: 'close', room, pid: H });

  // остальные ячейки — просто закрываем
  for (const [c, i] of [[0, 1], [1, 0]]) {
    const opened = await action({ type: 'pick', room, pid: H, c, i });
    if (opened.error) check(false, 'pick ' + c + ',' + i + ': ' + opened.error);
    await action({ type: 'close', room, pid: H });
  }
  const after = await state(room, H);
  check(after.allUsed && after.phase === 'playing', 'все ячейки взяты');

  const fin = await action({ type: 'final_start', room, pid: H, category: 'ФИНАЛ', q: 'Вопрос финала?', a: 'Ответ' });
  check(fin.phase === 'final_wager' && fin.final.stage === 'wager', 'финал: этап ставок');
  check(fin.final.q === 'Вопрос финала?', 'хост видит вопрос финала');
  const p1f = await state(room, P1);
  check(p1f.final.q === null, 'игрок не видит вопрос на этапе ставок');

  await action({ type: 'wager', room, pid: P1, n: 500 });   // ограничено счётом 50
  await action({ type: 'wager', room, pid: P2, n: 100000 }); // счёт 0
  const w1 = await state(room, P1);
  const w2 = await state(room, P2);
  check(w1.final.myWager === 50, 'ставка Ани ограничена счётом (50), получили ' + w1.final.myWager);
  check(w2.final.myWager === 0, 'ставка Бори при счёте 0');
  const wDup = await action({ type: 'wager', room, pid: P1, n: 10 });
  check(!!wDup.error, 'повторная ставка запрещена');

  h = await action({ type: 'final_next', room, pid: H });
  check(h.phase === 'final_answer' && h.final.q === 'Вопрос финала?', 'этап вопроса');
  await action({ type: 'final_answer', room, pid: P1, text: 'Да' });
  await action({ type: 'final_answer', room, pid: P2, text: 'Нет' });
  const sub = await state(room, H);
  check(sub.final.submitted.answers.join(',') === 'true,true', 'хост видит, что ответили оба');
  check(sub.final.answers === null, 'хост не видит тексты ответов до раскрытия');

  h = await action({ type: 'final_next', room, pid: H });
  check(h.phase === 'final_reveal' && h.final.answers[P1] === 'Да', 'раскрытие ответов');
  const j = await action({ type: 'final_verdict', room, pid: H, target: P1, correct: true });
  check(!j.error, 'оценка выставлена');
  check(player(j, 'Аня').score === 100, 'итог Ани: 50 + ставка 50 = 100, получил ' + player(j, 'Аня').score);
  const j2v = await action({ type: 'final_verdict', room, pid: H, target: P2, correct: false });
  check(player(j2v, 'Боря').score === 0, 'Боря с нулевой ставкой остался при 0');

  h = await action({ type: 'final_done', room, pid: H });
  check(h.phase === 'ended', 'игра завершена');

  console.log('— Статика —');
  for (const p of ['/', '/host', '/play', '/css/style.css', '/js/common.js', '/js/host.js', '/js/play.js']) {
    const resp = await fetch(BASE + p);
    check(resp.status === 200, p + ' → 200');
  }
  const nope = await fetch(BASE + '/api/state?room=ZZZZ&pid=x&v=-1');
  check(nope.status === 404, 'неизвестная комната → 404');

  console.log('');
  if (failed) { console.error('ПРОВАЛОНО: ' + failed); process.exit(1); }
  console.log('ВСЕ ТЕСТЫ ПРОЙДЕНЫ ✓');
})().catch(e => { console.error(e); process.exit(1); });
