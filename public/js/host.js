'use strict';
/* ============================================================
   ЭКРАН ВЕДУЩЕГО: доска, вопросы, счёт, финал
   ============================================================ */
const LS = 'si_host_v1';
const SCREENS = ['s-lobby', 's-board', 's-question', 's-final', 's-ended'];

let sess = store.get(LS, null);      // {room, pid}
let S = null;                        // последнее состояние
let lastV = -1;
let offset = 0;                      // серверное время − локальное
let prevScores = {};
let lastVerdictAt = 0;
let verdictHideTimer = null;
let boardKey = '';
let queueSig = '';
let finalSetupOpen = false;
let finalPrefilled = false;
let joinLink = '';
let timerLastSec = null;

function showScreen(id) {
  SCREENS.forEach(s => { const el = $(s); if (el) el.hidden = (s !== id); });
}

/* ------------------------------------------------ жизненный цикл */
async function init() {
  // кнопки
  $('btnStart').onclick = () => act('start');
  $('btnCopy').onclick = copyLink;
  $('btnPaste').onclick = () => { $('pasteModal').hidden = false; };
  $('btnPasteCancel').onclick = () => { $('pasteModal').hidden = true; };
  $('btnPasteOk').onclick = importPasted;
  $('packFile').onchange = importFile;
  $('btnRestart').onclick = restartGame;
  $('btnRestart2').onclick = restartGame;
  $('btnFinal').onclick = openFinalSetup;
  $('btnFinalCancel').onclick = () => { finalSetupOpen = false; if (S) render(S); };
  $('btnFinalStart').onclick = startFinal;
  $('btnEndNoFinal').onclick = endNoFinal;
  $('btnReveal').onclick = () => act('reveal');
  $('btnCorrect').onclick = () => act('answer', { correct: true });
  $('btnWrong').onclick = () => act('answer', { correct: false });
  $('btnClose').onclick = () => act('close');
  $('btnQueueReset').onclick = () => act('queue_reset');
  $('btnTimer30').onclick = () => act('timer', { on: true, secs: 30 });
  $('btnTimer60').onclick = () => act('timer', { on: true, secs: 60 });
  $('btnTimerOff').onclick = () => act('timer', { on: false });
  $('btnFinalNext').onclick = finalNext;
  $('btnFinalDone').onclick = () => act('final_done');

  const snd = $('btnSound');
  const upd = () => { snd.textContent = SFX.enabled ? '🔊' : '🔇'; };
  snd.onclick = () => { SFX.toggle(); upd(); SFX.select(); };
  upd();

  document.addEventListener('keydown', onKey);

  if (sess) {
    const st = await post({ type: 'resume', room: sess.room, pid: sess.pid });
    if (st && !st.error) { begin(st); return; }
    store.set(LS, null);
    sess = null;
  }
  const st = await post({ type: 'create' });
  if (!st || st.error) { toast('Не удалось создать игру: ' + ((st && st.message) || 'сервер недоступен')); return; }
  sess = { room: st.code, pid: st.me.id };
  store.set(LS, sess);
  begin(st);
}

function begin(st) {
  applyState(st);
  startPoll({
    room: sess.room,
    pid: sess.pid,
    onState: applyState,
    onError: data => {
      if (data.error === 'not_found') {
        store.set(LS, null);
        toast('Игра не найдена — создаём новую…');
        setTimeout(() => location.reload(), 1400);
      } else toast(data.message || 'Ошибка доступа');
    },
  });
}

function applyState(st) {
  if (!st || st.error || typeof st.v !== 'number') return;
  if (st.v < lastV) return;
  const phaseChanged = S && S.phase !== st.phase;
  lastV = st.v;
  S = st;
  offset = st.srv - Date.now();
  if (phaseChanged) finalSetupOpen = false;
  render(st);
  if (phaseChanged) {
    if (st.phase === 'playing' && lastV > 0) SFX.select();
    if (st.phase === 'ended') SFX.win();
  }
}

async function act(type, extra) {
  if (!sess) return null;
  const st = await post(Object.assign({ type, room: sess.room, pid: sess.pid }, extra || {}));
  if (st && st.error) { toast(st.message || 'Ошибка'); return st; }
  applyState(st);
  return st;
}

function restartGame() {
  if (confirm('Начать новую игру? Счёт и доска будут сброшены.')) act('restart');
}
function endNoFinal() {
  if (confirm('Завершить игру без финала?')) act('end');
}

function copyLink() {
  const done = () => toast('Ссылка скопирована — отправьте друзьям', true);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(joinLink).then(done).catch(fallback);
  } else fallback();
  function fallback() {
    const ta = document.createElement('textarea');
    ta.value = joinLink; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('Скопируйте вручную: ' + joinLink); }
    ta.remove();
  }
}

/* ------------------------------------------------ рендер */
function render(s) {
  $('roomChip').hidden = false;
  $('roomCodeTxt').textContent = s.code;

  if (s.phase === 'lobby') { showScreen('s-lobby'); renderLobby(s); }
  else if (s.phase === 'playing') {
    if (finalSetupOpen) { showScreen('s-final'); renderFinalSetup(); }
    else { showScreen('s-board'); renderBoard(s); renderScores(s); }
  }
  else if (s.phase === 'question') { showScreen('s-question'); renderQuestion(s); renderScores(s); }
  else if (s.phase.startsWith('final')) { showScreen('s-final'); renderFinal(s); renderScores(s); }
  else if (s.phase === 'ended') { showScreen('s-ended'); renderScores(s); buildPodium($('podium'), s.players); }

  if (s.phase !== 'question') { lastVerdictAt = 0; queueSig = ''; clearTimeout(verdictHideTimer); }
}

function renderLobby(s) {
  $('bigCode').textContent = s.code;
  joinLink = location.origin + '/play?room=' + s.code;
  $('joinLink').textContent = joinLink;

  const img = $('qrImg');
  if (img.dataset.code !== s.code) {
    img.dataset.code = s.code;
    img.hidden = false;
    img.src = 'https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=6&data=' + encodeURIComponent(joinLink);
    img.onerror = () => { img.hidden = true; };
  }

  renderChips($('lobbyPlayers'), s.players);
  $('lobbyCount').textContent = s.players.length;
  $('lobbyEmpty').hidden = s.players.length > 0;

  const qCount = s.board.reduce((n, c) => n + c.cells.length, 0);
  $('packTitle').textContent = s.pkgTitle;
  $('packMeta').textContent = `${s.board.length} категорий · ${qCount} вопросов` + (s.final ? ' · финал есть' : '');
}

function renderBoard(s) {
  const key = s.board.map(c => c.title + '|' + c.cells.map(x => x.used ? 1 : 0).join('')).join('/');
  if (key === boardKey) return;
  boardKey = key;

  const box = $('board');
  box.style.setProperty('--cols', s.board.length);
  box.innerHTML = '';
  s.board.forEach(cat => {
    const h = document.createElement('div');
    h.className = 'board-cat';
    h.textContent = cat.title;
    box.appendChild(h);
  });
  const rows = Math.max(1, ...s.board.map(c => c.cells.length));
  let n = 0;
  for (let r = 0; r < rows; r++) {
    s.board.forEach((cat, ci) => {
      const cell = cat.cells[r];
      const b = document.createElement('div');
      if (!cell) { box.appendChild(b); return; }
      b.className = 'board-cell' + (cell.used ? ' used' : '');
      b.style.animationDelay = Math.min(n * 0.02, 0.8) + 's';
      n++;
      if (!cell.used) {
        b.textContent = cell.value;
        b.setAttribute('role', 'button');
        b.tabIndex = 0;
        b.onclick = () => { SFX.select(); act('pick', { c: ci, i: r }); };
      } else b.textContent = '';
      box.appendChild(b);
    });
  }
}

function renderScores(s) {
  const list = $('scoreList');
  const sorted = [...s.players].sort((a, b) => b.score - a.score);
  list.innerHTML = '';
  sorted.forEach(p => {
    const row = document.createElement('div');
    row.className = 'score-row' + (s.answering === p.id ? ' answering' : '') + (p.out ? ' out' : '');
    row.innerHTML = `<span class="em">${esc(p.emoji)}</span>
      <span class="nm">${esc(p.name)}${p.connected ? '' : '<small>не в сети</small>'}</span>
      <span class="sc">${p.score}</span>`;
    list.appendChild(row);
    const prev = prevScores[p.id];
    if (prev !== undefined && prev !== p.score) {
      const sc = row.querySelector('.sc');
      sc.classList.add(p.score > prev ? 'up' : 'down');
    }
    prevScores[p.id] = p.score;
  });
  $('boardDone').hidden = !(s.allUsed && s.phase === 'playing');
}

function renderQuestion(s) {
  const cat = s.board[s.current.c];
  const cell = cat.cells[s.current.i];
  $('qCategory').textContent = cat.title;
  $('qValue').textContent = cell.value;

  const qKey = s.current.c + '-' + s.current.i;
  if (renderQuestion.key !== qKey) {
    renderQuestion.key = qKey;
    $('qText').textContent = cell.q;
    const img = $('qImg');
    if (cell.img) { img.src = cell.img; img.hidden = false; } else { img.hidden = true; img.removeAttribute('src'); }
    $('qReveal').hidden = true;
    $('qAnswer').textContent = '';
    $('qPeekTxt').textContent = cell.a || '—';
    queueSig = '';
    lastVerdictAt = 0;
    clearTimeout(verdictHideTimer);
    $('qVerdict').hidden = true;
  }

  $('qReveal').hidden = !s.revealed;
  if (s.revealed) $('qAnswer').textContent = cell.a || '—';
  $('qPeek').hidden = false;

  // очередь
  const sig = s.queue.join(',');
  if (sig !== queueSig) {
    const prevLen = queueSig ? queueSig.split(',').length : 0;
    const grew = s.queue.length > prevLen;
    queueSig = sig;
    const box = $('qQueue');
    if (!s.queue.length) {
      box.innerHTML = '<div class="q-queue-empty">Ждём смелых…</div>';
    } else {
      box.innerHTML = '';
      s.queue.forEach((pid, idx) => {
        const p = s.players.find(x => x.id === pid);
        if (!p) return;
        const d = document.createElement('div');
        d.className = 'q-item';
        d.innerHTML = `<span class="rank">${idx + 1}</span><span class="em">${esc(p.emoji)}</span><span class="nm">${esc(p.name)}</span>`;
        box.appendChild(d);
      });
      if (grew) SFX.buzz();
    }
    // новый участник в очереди — убираем вспышку «неверно»
    const vb = $('qVerdict');
    if (grew && vb.classList.contains('bad')) vb.hidden = true;
  }

  // вердикт
  const v = s.verdict;
  const box = $('qVerdict');
  if (!v) {
    box.hidden = true;
    lastVerdictAt = 0;
    clearTimeout(verdictHideTimer);
  } else if (v.at !== lastVerdictAt) {
    lastVerdictAt = v.at;
    box.hidden = false;
    if (v.type === 'correct') {
      box.className = 'q-verdict good';
      box.innerHTML = `✅ ВЕРНО!<br><span style="font-size:.42em; color:#b9ffd4">+${v.delta} · ${esc(v.name)}</span>`;
      SFX.correct();
      confetti();
    } else {
      box.className = 'q-verdict bad';
      box.innerHTML = `❌ НЕВЕРНО<br><span style="font-size:.42em; color:#ffd7de">${v.delta} · ${esc(v.name)} — очередь продолжается</span>`;
      SFX.wrong();
      clearTimeout(verdictHideTimer);
      verdictHideTimer = setTimeout(() => {
        if (lastVerdictAt === v.at) box.hidden = true;
      }, 1600);
    }
  }
}
renderQuestion.key = '';

/* ------------------------------------------------ финал */
function openFinalSetup() {
  if (!S || !S.allUsed) return;
  finalSetupOpen = true;
  finalPrefilled = false;
  render(S);
}

function renderFinalSetup() {
  $('finalSetup').hidden = false;
  $('finalLive').hidden = true;
  if (!finalPrefilled && S && S.final) {
    finalPrefilled = true;
    $('finCat').value = S.final.category || '';
    $('finQ').value = S.final.q || '';
    $('finA').value = S.final.a || '';
  }
}

async function startFinal() {
  const q = $('finQ').value.trim();
  if (!q && !(S && S.final && S.final.q)) { toast('Добавьте вопрос финала'); return; }
  const st = await act('final_start', {
    category: $('finCat').value.trim(),
    q,
    a: $('finA').value.trim(),
  });
  if (st && !st.error) { finalSetupOpen = false; SFX.win(); }
}

async function finalNext() {
  if (!S || !S.final) return;
  await act('final_next');
  SFX.reveal();
}

function renderFinal(s) {
  finalSetupOpen = false;
  $('finalSetup').hidden = true;
  $('finalLive').hidden = false;

  const st = s.final.stage;
  $('finalStage').textContent =
    st === 'wager' ? 'ЭТАП 1 · СТАВКИ' :
    st === 'question' ? 'ЭТАП 2 · ВОПРОС' :
    st === 'reveal' ? 'ЭТАП 3 · РАСКРЫТИЕ' : 'ФИНАЛ';

  $('finalCat').textContent = s.final.category;
  const qEl = $('finalQ');
  qEl.hidden = !s.final.q;
  if (s.final.q) qEl.textContent = s.final.q;
  const aEl = $('finalA');
  aEl.hidden = !(s.final.a && st === 'reveal');
  if (s.final.a && st === 'reveal') aEl.textContent = s.final.a;

  // список игроков
  const list = $('finalList');
  list.innerHTML = '';
  s.players.forEach((p, i) => {
    const row = document.createElement('div');
    row.className = 'final-row';
    row.style.animationDelay = (i * 0.05) + 's';
    let html = `<span class="em">${esc(p.emoji)}</span><span class="nm">${esc(p.name)}</span>`;

    if (st === 'wager') {
      const done = s.final.submitted && s.final.submitted.wagers[i];
      html += `<span class="st${done ? ' done' : ''}">${done ? '✓ ставка принята' : 'ждём ставку…'}</span>`;
    } else if (st === 'question') {
      const done = s.final.submitted && s.final.submitted.answers[i];
      html += `<span class="st${done ? ' done' : ''}">${done ? '✓ ответ отправлен' : 'ждём ответ…'}</span>`;
    } else if (st === 'reveal') {
      const wager = (s.final.wagers && s.final.wagers[p.id]) || 0;
      const ans = (s.final.answers && s.final.answers[p.id]) || '—';
      const vd = s.final.verdicts && s.final.verdicts[p.id];
      html += `<span class="wg">${wager}</span><span class="ans" title="${esc(ans)}">${esc(ans)}</span>`;
      html += vd === 'correct' ? '<span class="verdict-tag ok">✓</span>'
        : vd === 'wrong' ? '<span class="verdict-tag bad">✗</span>'
        : '<span class="st">поставь оценку</span>';
      row.classList.add('judge');
      if (vd === 'correct') row.classList.add('v-ok');
      if (vd === 'wrong') row.classList.add('v-bad');
      row.onclick = () => {
        const next = !(s.final.verdicts && s.final.verdicts[p.id] === 'correct');
        act('final_verdict', { target: p.id, correct: next });
      };
    }
    row.innerHTML = html;
    list.appendChild(row);
  });

  const nextBtn = $('btnFinalNext');
  const doneBtn = $('btnFinalDone');
  if (st === 'wager') { nextBtn.hidden = false; nextBtn.textContent = '📖 Показать вопрос'; doneBtn.hidden = true; }
  else if (st === 'question') { nextBtn.hidden = false; nextBtn.textContent = '🔓 Показать ответы'; doneBtn.hidden = true; }
  else { nextBtn.hidden = true; doneBtn.hidden = false; }
}

/* ------------------------------------------------ импорт пакета */
async function importPasted() {
  const raw = $('pasteArea').value.trim();
  if (!raw) { toast('Вставьте JSON'); return; }
  let data;
  try { data = JSON.parse(raw); } catch (e) { toast('Это не JSON: ' + e.message); return; }
  const st = await act('import', { data });
  if (st && !st.error) {
    $('pasteModal').hidden = true;
    $('pasteArea').value = '';
    boardKey = '';
    toast('Пакет загружен ✓', true);
  }
}

async function importFile(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); }
  catch (err) { toast('Файл не является корректным JSON'); e.target.value = ''; return; }
  const st = await act('import', { data });
  if (st && !st.error) {
    boardKey = '';
    toast('Пакет «' + (data.title || file.name) + '» загружен ✓', true);
  }
  e.target.value = '';
}

/* ------------------------------------------------ клавиатура ведущего */
function onKey(e) {
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  if (!S) return;
  const q = S.phase === 'question';

  if (e.code === 'Space') {
    e.preventDefault();
    if (q && !S.revealed) { SFX.reveal(); act('reveal'); }
    return;
  }
  if (e.code === 'Enter') {
    e.preventDefault();
    if (!q) return;
    if (S.revealed || (S.verdict && S.verdict.type === 'correct')) act('close');
    else if (!S.queue.length) { SFX.reveal(); act('reveal'); }
    return;
  }
  if (e.code === 'KeyY' || e.code === 'Digit1') { if (q) act('answer', { correct: true }); return; }
  if (e.code === 'KeyN' || e.code === 'Digit0') { if (q) act('answer', { correct: false }); return; }
  if (e.code === 'KeyR') { if (q) act('queue_reset'); return; }
  if (e.code === 'KeyT') {
    if (q) {
      if (S.timer) act('timer', { on: false });
      else act('timer', { on: true, secs: 60 });
    }
    return;
  }
}

/* ------------------------------------------------ таймер */
setInterval(() => {
  const chip = $('timerChip');
  if (S && S.timer && S.phase === 'question') {
    const rem = Math.max(0, S.timer.endsAt - (Date.now() + offset));
    chip.hidden = false;
    $('timerTxt').textContent = Math.ceil(rem / 1000) + 'с';
    chip.classList.toggle('hot', rem <= 5000);
    const sec = Math.ceil(rem / 1000);
    if (sec !== timerLastSec) {
      timerLastSec = sec;
      if (sec <= 5 && sec > 0 && rem > 0) SFX.tick();
    }
  } else {
    chip.hidden = true;
    timerLastSec = null;
  }
}, 200);

init();
