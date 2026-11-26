'use strict';
/* ============================================================
   Общие утилиты: DOM, API (long-polling), звук, анимации
   ============================================================ */

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function $(id) { return document.getElementById(id); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function qsParam(n) { return new URLSearchParams(location.search).get(n); }

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
};

async function post(body) {
  try {
    const r = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await r.json();
  } catch (e) {
    return { error: 'network', message: 'Нет связи с сервером…' };
  }
}

/* Долгий опрос: держим запрос, пока состояние не изменится */
async function startPoll({ room, pid, onState, onError }) {
  let v = -1;
  for (;;) {
    try {
      const r = await fetch(`/api/state?room=${encodeURIComponent(room)}&pid=${encodeURIComponent(pid)}&v=${v}`, { cache: 'no-store' });
      const data = await r.json();
      if (data.error) { if (onError) onError(data); return; }
      if (typeof data.v === 'number' && data.v >= v) { v = data.v; onState(data); }
    } catch (e) {
      await sleep(1600);
    }
  }
}

let toastTimer = null;
function toast(msg, ok) {
  const t = $('toast');
  if (!t) return;
  t.hidden = false;
  t.textContent = msg;
  t.className = 'toast' + (ok ? ' ok' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3400);
}

function renderChips(el, players) {
  el.innerHTML = players.map(p =>
    `<span class="player-chip"><span class="em">${esc(p.emoji)}</span>${esc(p.name)}<span class="dot${p.connected ? '' : ' off'}"></span></span>`
  ).join('');
}

function buildPodium(el, players) {
  const sorted = [...players].sort((a, b) => b.score - a.score);
  const medals = ['🥇', '🥈', '🥉'];
  el.innerHTML = '';
  sorted.forEach((p, i) => {
    const d = document.createElement('div');
    d.className = 'pod' + (i < 3 ? ' p' + (i + 1) : '');
    d.style.animationDelay = (i * 0.12) + 's';
    d.innerHTML = `<div class="medal">${medals[i] || '🏅'}</div>
      <div class="nm">${esc(p.emoji)} ${esc(p.name)}</div>
      <div class="sc">${p.score}</div>`;
    el.appendChild(d);
  });
}

function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} }

function confetti(cx, cy) {
  const x = cx == null ? window.innerWidth / 2 : cx;
  const y = cy == null ? window.innerHeight / 2 : cy;
  const colors = ['#ffcc33', '#38e1ff', '#ff4fd8', '#2ee06a', '#ffffff', '#ff6b83'];
  for (let i = 0; i < 42; i++) {
    const d = document.createElement('div');
    d.className = 'confetti-bit';
    d.style.background = colors[i % colors.length];
    d.style.left = x + 'px';
    d.style.top = y + 'px';
    document.body.appendChild(d);
    const ang = Math.random() * Math.PI * 2;
    const dist = 130 + Math.random() * 280;
    const dx = Math.cos(ang) * dist;
    const dy = Math.sin(ang) * dist - 140;
    const rot = 720 * (Math.random() > 0.5 ? 1 : -1);
    const anim = d.animate([
      { transform: 'translate(0,0) rotate(0deg)', opacity: 1 },
      { transform: `translate(${dx}px, ${dy + 320}px) rotate(${rot}deg)`, opacity: 0 },
    ], { duration: 950 + Math.random() * 750, easing: 'cubic-bezier(.2,.7,.4,1)' });
    anim.onfinish = () => d.remove();
  }
}

/* ------------------------------------------------ звуки (WebAudio) */
const SFX = (() => {
  let ctx = null;
  let enabled = store.get('si_sound', true);

  function ac() {
    if (!ctx) {
      try { ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return null; }
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  document.addEventListener('pointerdown', () => ac(), { once: true });

  function tone(freq, dur, type, vol, when, slideTo) {
    if (!enabled) return;
    const c = ac();
    if (!c) return;
    type = type || 'sine'; vol = vol == null ? 0.2 : vol; when = when || 0;
    try {
      const t0 = c.currentTime + when;
      const o = c.createOscillator();
      const g = c.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t0);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t0 + dur);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(vol, t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g);
      g.connect(c.destination);
      o.start(t0);
      o.stop(t0 + dur + 0.06);
    } catch (e) {}
  }

  return {
    get enabled() { return enabled; },
    toggle() { enabled = !enabled; store.set('si_sound', enabled); return enabled; },
    buzz() { tone(240, 0.16, 'square', 0.2, 0, 170); tone(150, 0.2, 'sawtooth', 0.13, 0.04, 95); },
    correct() { [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.2, 'triangle', 0.18, i * 0.09)); },
    wrong() { tone(230, 0.5, 'sawtooth', 0.18, 0, 70); },
    reveal() { tone(520, 0.3, 'sine', 0.14, 0, 1500); },
    join() { tone(660, 0.14, 'sine', 0.14); tone(880, 0.2, 'sine', 0.14, 0.12); },
    tick() { tone(1250, 0.05, 'square', 0.1); },
    select() { tone(700, 0.07, 'sine', 0.13); },
    win() { [523, 659, 784, 1047, 1319].forEach((f, i) => tone(f, 0.28, 'triangle', 0.18, i * 0.12)); },
  };
})();

const EMOJIS = ['🦊', '🐼', '🤖', '👻', '👽', '🐱', '🐯', '🐸', '🦁', '🦄', '🐙', '🦋',
  '🔥', '💀', '🎭', '⚽', '🎸', '🧠', '🚀', '🍄', '👑', '😎', '🤠', '🧛',
  '🧙', '🦸', '🎅', '🧚', '🍓', '🍕', '🌮', '🎲', '💡', '🌈'];
