'use strict';
/* ============================================================
   ТЕЛЕФОН ИГРОКА: вход, доска, «БЕРУ!», финал
   ============================================================ */
const PSCREENS = ['p-join', 'p-wait', 'p-board', 'p-question', 'p-final', 'p-ended'];

let stored = store.get('si_player', null); // {room, pid, name, emoji}
let urlRoom = (qsParam('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
let room = urlRoom || (stored ? stored.room : '');
let pid = stored && stored.room === room ? stored.pid : null;
let S = null;
let lastV = -1;
let offset = 0;
let prevScore = null;
let lastVerdictAt = 0;
let verdictHideTimer = null;
let boardKey = '';
let queueSig = '';
let joinStarted = false;
let timerLastSec = null;
let pickedEmoji = (stored && stored.emoji) || EMOJIS[Math.floor(Math.random() * EMOJIS.length)];

function showScreen(id) {
  PSCREENS.forEach(s => { const el = $(s); if (el) el.hidden = (s !== id); });
}

/* ------------------------------------------------ вход */
function buildEmojiPicker() {
  const box = $('emojiPick');
  box.innerHTML = '';
  EMOJIS.forEach(em => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = em;
    if (em === pickedEmoji) b.classList.add('sel');
    b.onclick = () => {
      pickedEmoji = em;
      [...box.children].forEach(c => c.classList.toggle('sel', c === b));
      SFX.select();
    };
    box.appendChild(b);
  });
}

async function doJoin() {
  const code = $('inCode').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const name = $('inName').value.trim();
  $('inCode').value = code;
  if (code.length < 4) { showErr('Введите код из 4 символов'); return; }
  if (!name) { showErr('Как тебя зовут?'); return; }
  $('joinErr').hidden = true;
  $('btnJoin').disabled = true;
  const st = await post({
    type: 'join', room: code, name, emoji: pickedEmoji,
    pid: stored && stored.room === code ? stored.pid : null,
  });
  $('btnJoin').disabled = false;
  if (!st || st.error) { showErr((st && st.message) || 'Нет связи с сервером'); return; }
  room = code;
  pid = st.me.id;
  stored = { room: code, pid, name, emoji: pickedEmoji };
  store.set('si_player', stored);
  SFX.join();
  vibrate(50);
  applyState(st);
  if (!joinStarted) beginPoll();
}

function showErr(msg) {
  const e = $('joinErr');
  e.hidden = false;
  e.textContent = msg;
}

function beginPoll() {
  joinStarted = true;
  startPoll({
    room, pid,
    onState: applyState,
    onError: data => {
      if (data.error === 'unknown_pid') {
        pid = null;
        stored = null;
        store.set('si_player', null);
        joinStarted = false;
        showScreen('p-join');
        showErr('Сессия устарела — войди ещё раз');
      } else {
        joinStarted = false;
        showScreen('p-join');
        showErr(data.message || 'Игра не найдена');
      }
    },
  });
}

function applyState(st) {
  if (!st || st.error || typeof st.v !== 'number') return;
  if (st.v < lastV) return;
  const prevPhase = S && S.phase;
  lastV = st.v;
  S = st;
  offset = st.srv - Date.now();
  render(st);
  if (prevPhase !== st.phase) {
    if (st.phase === 'ended') SFX.win();
    if (st.phase === 'playing') SFX.select();
  }
}

async function act(type, extra) {
  if (!room || !pid) return null;
  const st = await post(Object.assign({ type, room, pid }, extra || {}));
  if (st && st.error) { toast(st.message || 'Ошибка'); return st; }
  applyState(st);
  return st;
}

/* ------------------------------------------------ рендер */
function render(s) {
  const me = s.players.find(p => p.id === s.me.id) || s.me;

  if (s.phase === 'lobby') {
    showScreen('p-wait');
    renderChips($('waitPlayers'), s.players);
    $('waitMe').innerHTML = `<span style="font-size:22px">${esc(me.emoji || '🙂')}</span> ${esc(me.name || '')} <span style="color:var(--dim);font-weight:600">· ты в игре</span>`;
    return;
  }
  if (s.phase === 'playing') {
    showScreen('p-board');
    $('pbMe').innerHTML = `<span class="em">${esc(me.emoji || '🙂')}</span>${esc(me.name || '')}`;
    setScore($('pbScore'), me.score);
    renderMiniBoard(s);
    return;
  }
  if (s.phase === 'question') {
    showScreen('p-question');
    renderQuestion(s, me);
    return;
  }
  if (s.phase.startsWith('final')) {
    showScreen('p-final');
    renderFinal(s, me);
    return;
  }
  if (s.phase === 'ended') {
    showScreen('p-ended');
    buildPodium($('pPodium'), s.players);
  }
}

function setScore(el, val) {
  el.textContent = val;
  if (prevScore !== null && prevScore !== val) {
    el.classList.remove('up', 'down');
    void el.offsetWidth;
    el.classList.add(val > prevScore ? 'up' : 'down');
  }
  prevScore = val;
}

function renderMiniBoard(s) {
  const key = s.board.map(c => c.title + '|' + c.cells.map(x => x.used ? 1 : 0).join('')).join('/');
  if (key === boardKey) return;
  boardKey = key;
  const box = $('pBoard');
  box.style.setProperty('--cols', Math.min(s.board.length, 3));
  box.innerHTML = '';
  s.board.forEach(cat => {
    const h = document.createElement('div');
    h.className = 'board-cat';
    h.textContent = cat.title;
    box.appendChild(h);
  });
  const rows = Math.max(1, ...s.board.map(c => c.cells.length));
  for (let r = 0; r < rows; r++) {
    s.board.forEach(cat => {
      const cell = cat.cells[r];
      const b = document.createElement('div');
      if (cell) {
        b.className = 'board-cell' + (cell.used ? ' used' : '');
        b.textContent = cell.used ? '' : cell.value;
      }
      box.appendChild(b);
    });
  }
}

function renderQuestion(s, me) {
  const cat = s.board[s.current.c];
  const cell = cat.cells[s.current.i];
  $('pqCat').textContent = cat.title;
  $('pqVal').textContent = cell.value;

  const qKey = s.current.c + '-' + s.current.i;
  if (renderQuestion.key !== qKey) {
    renderQuestion.key = qKey;
    $('pqText').textContent = cell.q;
    const img = $('pqImg');
    if (cell.img) { img.src = cell.img; img.hidden = false; } else { img.hidden = true; img.removeAttribute('src'); }
    $('pqReveal').hidden = true;
    $('pqVerdict').hidden = true;
    lastVerdictAt = 0;
    clearTimeout(verdictHideTimer);
    queueSig = '';
    SFX.reveal();
    vibrate(30);
  }

  $('pqMe').innerHTML = `<span class="em">${esc(me.emoji || '🙂')}</span>${esc(me.name || '')}`;
  setScore($('pqScore'), me.score);

  $('pqReveal').hidden = !s.revealed;
  if (s.revealed) $('pqAnswer').textContent = cell.a || '—';

  // очередь
  const sig = s.queue.join(',');
  if (sig !== queueSig) {
    const prevLen = queueSig ? queueSig.split(',').length : 0;
    const grew = s.queue.length > prevLen;
    queueSig = sig;
    const box = $('pqQueue');
    if (!s.queue.length) {
      box.hidden = true;
      box.innerHTML = '';
    } else {
      box.hidden = false;
      box.innerHTML = '';
      s.queue.forEach((id, idx) => {
        const p = s.players.find(x => x.id === id);
        if (!p) return;
        const d = document.createElement('div');
        d.className = 'q-item';
        d.innerHTML = `<span class="rank">${idx + 1}</span><span class="em">${esc(p.emoji)}</span><span class="nm">${esc(p.name)}</span>`;
        box.appendChild(d);
      });
      if (grew) { SFX.buzz(); vibrate(40); }
    }
    const vb = $('pqVerdict');
    if (grew && vb.classList.contains('bad')) vb.hidden = true;
  }

  // вердикт
  const v = s.verdict;
  const vb = $('pqVerdict');
  if (!v) {
    vb.hidden = true;
    lastVerdictAt = 0;
    clearTimeout(verdictHideTimer);
  } else if (v.at !== lastVerdictAt) {
    lastVerdictAt = v.at;
    vb.hidden = false;
    if (v.type === 'correct') {
      vb.className = 'q-verdict good';
      vb.innerHTML = `✅ ВЕРНО!<br><span style="font-size:.4em">+${v.delta} · ${esc(v.name)}</span>`;
      SFX.correct();
      if (v.id === s.me.id) { vibrate([80, 50, 80, 50, 120]); confetti(); }
      else confetti();
    } else {
      vb.className = 'q-verdict bad';
      vb.innerHTML = `❌ НЕВЕРНО<br><span style="font-size:.4em">${v.delta} · ${esc(v.name)}</span>`;
      SFX.wrong();
      if (v.id === s.me.id) vibrate([150, 80, 150]);
      clearTimeout(verdictHideTimer);
      verdictHideTimer = setTimeout(() => {
        if (lastVerdictAt === v.at) vb.hidden = true;
      }, 1600);
    }
  }

  renderBuzz(s, me);
}
renderQuestion.key = '';

function renderBuzz(s, me) {
  const btn = $('btnBuzz');
  const sub = $('buzzSub');
  const myIdx = s.queue.indexOf(s.me.id);
  const outFlag = !!(me && me.out);
  const answered = s.revealed || (s.verdict && s.verdict.type === 'correct');

  btn.classList.remove('queued', 'answer', 'dead');
  if (s.answering === s.me.id) {
    btn.classList.add('answer');
    btn.textContent = 'ОТВЕЧАЕТЕ!';
    sub.textContent = 'Говори ответ вслух — ведущий оценивает';
  } else if (myIdx >= 0) {
    btn.classList.add('queued');
    btn.textContent = 'ВЫ В ОЧЕРЕДИ #' + (myIdx + 1);
    sub.textContent = 'Ждём решения ведущего';
  } else if (outFlag) {
    btn.classList.add('dead');
    btn.textContent = 'ВЫ УЖЕ ОТВЕЧАЛИ';
    sub.textContent = 'В этом вопросе вы уже ошиблись';
  } else if (answered) {
    btn.classList.add('dead');
    btn.textContent = 'ОТВЕТ ПОКАЗАН';
    sub.textContent = '';
  } else {
    btn.textContent = 'БЕРУ!';
    sub.textContent = 'Жми, пока не опоздал!';
  }
  btn.disabled = false;
}

/* ------------------------------------------------ финал на телефоне */
function renderFinal(s, me) {
  const st = s.final.stage;
  $('pfMe').innerHTML = `<span class="em">${esc(me.emoji || '🙂')}</span>${esc(me.name || '')}`;
  setScore($('pfScore'), me.score);
  $('pfCat').textContent = s.final.category;
  $('pfStage').textContent =
    st === 'wager' ? 'ЭТАП 1 · СТАВКИ' :
    st === 'question' ? 'ЭТАП 2 · ОТВЕТЫ' :
    st === 'reveal' ? 'ЭТАП 3 · РАСКРЫТИЕ' : 'ФИНАЛ';

  const wagerBox = $('pfWagerBox');
  const ansBox = $('pfAnswerBox');
  const revBox = $('pfReveal');

  wagerBox.hidden = st !== 'wager';
  ansBox.hidden = st !== 'question';
  revBox.hidden = st !== 'reveal' && st !== 'done';

  if (st === 'wager') {
    $('pfMax').textContent = me.score;
    const done = s.final.myWager !== null && s.final.myWager !== undefined;
    $('pfWagerOk').hidden = !done;
    if (done) {
      $('pfWager').value = s.final.myWager;
      $('pfWager').disabled = true;
      $('btnWager').disabled = true;
      $('btnWager').textContent = 'Ставка принята';
    }
    document.querySelectorAll('.wager-quick button').forEach(b => {
      b.disabled = done;
      b.onclick = () => {
        const w = b.dataset.w;
        $('pfWager').value = w === '0' ? 0 : w === 'half' ? Math.floor(me.score / 2) : me.score;
        SFX.select();
      };
    });
  }

  if (st === 'question') {
    $('pfQLabel').textContent = 'Твой ответ';
    $('pfQ').hidden = false;
    $('pfQ').textContent = s.final.q || '';
    const sent = s.final.myAnswer !== null && s.final.myAnswer !== undefined && s.final.myAnswer !== '';
    $('pfAnswerOk').hidden = !sent;
    if (sent) {
      $('pfAnswer').value = s.final.myAnswer;
      $('pfAnswer').disabled = true;
      $('btnFinalAnswer').disabled = true;
      $('btnFinalAnswer').textContent = 'Ответ отправлен';
    }
  }

  if (st === 'reveal' || st === 'done') {
    $('pfQ2').textContent = s.final.q || '';
    $('pfA2').textContent = s.final.a || '';
    const box = $('pfResults');
    box.innerHTML = '';
    s.players.forEach((p, i) => {
      const wager = (s.final.wagers && s.final.wagers[p.id]) || 0;
      const ans = (s.final.answers && s.final.answers[p.id]) || '—';
      const vd = s.final.verdicts && s.final.verdicts[p.id];
      const d = document.createElement('div');
      d.className = 'pf-res' + (vd === 'correct' ? ' v-ok' : vd === 'wrong' ? ' v-bad' : '') +
        (p.id === s.me.id ? ' me' : '');
      d.style.animationDelay = (i * 0.06) + 's';
      d.innerHTML = `<span style="font-size:20px">${esc(p.emoji)}</span>
        <span class="nm">${esc(p.name)}</span>
        <span class="wg">ставка ${wager}</span>
        <span class="vd">${vd === 'correct' ? '✅' : vd === 'wrong' ? '❌' : esc(ans)}</span>`;
      box.appendChild(d);
    });
  }
}

/* ------------------------------------------------ кнопка БЕРУ */
async function buzz() {
  if (!S || S.phase !== 'question') return;
  const st = await act('buzz');
  if (st && !st.error) vibrate(50);
}

/* ------------------------------------------------ инициализация */
function init() {
  buildEmojiPicker();
  if (room) $('inCode').value = room;
  if (stored && stored.name) $('inName').value = stored.name;
  if (stored && stored.emoji) {
    pickedEmoji = stored.emoji;
    [...$('emojiPick').children].forEach(b => b.classList.toggle('sel', b.textContent === pickedEmoji));
  }

  $('btnJoin').onclick = doJoin;
  $('inCode').addEventListener('input', e => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  });
  ['inCode', 'inName'].forEach(id => {
    $(id).addEventListener('keydown', e => { if (e.key === 'Enter') doJoin(); });
  });

  $('btnBuzz').onclick = buzz;
  $('btnWager').onclick = () => {
    const n = Math.max(0, parseInt($('pfWager').value, 10) || 0);
    act('wager', { n });
  };
  $('btnFinalAnswer').onclick = () => {
    const text = $('pfAnswer').value.trim();
    if (!text) { toast('Впиши ответ'); return; }
    act('final_answer', { text });
  };

  // уже есть сессия — пробуем войти сразу
  if (pid && room) beginPoll();
}

/* таймер */
setInterval(() => {
  const box = $('pqTimer');
  if (S && S.timer && S.phase === 'question') {
    const rem = Math.max(0, S.timer.endsAt - (Date.now() + offset));
    box.hidden = false;
    const frac = S.timer.dur ? rem / (S.timer.dur * 1000) : 0;
    $('pqTimerBar').style.transform = 'scaleX(' + frac + ')';
    $('pqTimerTxt').textContent = Math.ceil(rem / 1000) + 'с';
    box.classList.toggle('hot', rem <= 5000);
    const sec = Math.ceil(rem / 1000);
    if (sec !== timerLastSec) {
      timerLastSec = sec;
      if (sec <= 5 && sec > 0) SFX.tick();
    }
  } else {
    box.hidden = true;
    timerLastSec = null;
  }
}, 200);

init();
