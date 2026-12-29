/* MATETA shell (v1) — the client is a renderer.
 * The wallet, the hazard rolls, the checkpoint deadlines and the payouts all live on
 * the server (server/index.js). Nothing here decides money.
 * Game -> shell: "BB|..." lines (unchanged bridge). Shell -> game: bb_<cmd> files. */
(() => {
  'use strict';

  const CP_SECONDS = 10;          // display only; the server owns the real deadline
  const DEATH_DELAY_MS = 500;
  const PLAYER_ID = (localStorage.getItem('mateta-player') ||
    ('p' + Math.random().toString(36).slice(2, 10)));
  localStorage.setItem('mateta-player', PLAYER_ID);

  const $ = (id) => document.getElementById(id);
  const ledgeText = (n) => `${n} ${n === 1 ? 'ledge' : 'ledges'}`;
  const fmt = (n) => 'UGX ' + Math.round(n).toLocaleString('en-UG');

  // ------------------------------------------------------------ server API
  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-mateta-player': PLAYER_ID },
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  }

  // ------------------------------------------------------------ state (mirrors server, never authoritative)
  const state = { wallet: 0, locked: 0, bestWin: 0, bestLedges: 0, stake: 0 };
  let ladder = [];
  let roundId = null, live = false, checkpointOpen = false, resultOpen = false, blocked = true;
  let activeStake = 0, cashoutValue = 0, level = 0, ledges = 0;
  let deadlineAt = 0, timerInterval = null, deathTimer = null, gameReady = false;
  let lastLandingAt = performance.now(), inputEvents = 0, busy = false;

  // ------------------------------------------------------------ layout
  const frame = $('frame');
  function layout() {
    const w = window.innerWidth, h = window.innerHeight, aspect = 540 / 960;
    let fw = w, fh = w / aspect;
    if (fh > h) { fh = h; fw = h * aspect; }
    frame.style.width = fw + 'px'; frame.style.height = fh + 'px';
  }
  window.addEventListener('resize', layout); layout();

  // ------------------------------------------------------------ input gate
  const GATED_STARTS = ['keydown', 'keypress', 'touchstart', 'pointerdown', 'mousedown', 'touchmove', 'pointermove'];
  function hitsGameArea(e) {
    const t = e.target;
    if (!t || t === document || t === document.body || t === document.documentElement) return true;
    if (t === frame || frame.contains(t)) return false;
    return true;
  }
  GATED_STARTS.forEach((type) =>
    window.addEventListener(type, (e) => {
      if (blocked && hitsGameArea(e)) { e.stopImmediatePropagation(); e.preventDefault(); }
    }, { capture: true, passive: false }));
  ['pointerdown', 'touchstart', 'keydown'].forEach((type) =>
    window.addEventListener(type, () => { inputEvents++; }, { capture: true, passive: true }));
  function setBlocked(v) { blocked = v; }

  // ------------------------------------------------------------ shell -> game commands
  const CMDS = ['freeze', 'resume', 'heal', 'reset'];
  function send(cmd, tries = 0) {
    try {
      Module.FS_createPath('/', '_savedata', true, true);
      CMDS.forEach((c) => { try { Module.FS_unlink('/_savedata/bb_' + c); } catch (e) { /* none */ } });
      Module.FS_createDataFile('/_savedata', 'bb_' + cmd, cmd, true, true, true);
    } catch (e) {
      if (tries < 40) setTimeout(() => send(cmd, tries + 1), 250);
    }
  }
  let cmdWatchdog = null, watchedCmd = null, cmdAcked = false;
  function sendUntilAck(cmd) {
    if (cmdWatchdog) { clearInterval(cmdWatchdog); cmdWatchdog = null; }
    watchedCmd = cmd; cmdAcked = false; send(cmd);
    let tries = 0;
    cmdWatchdog = setInterval(() => {
      if (cmdAcked || !live ||
          (watchedCmd === 'freeze' && !checkpointOpen) ||
          (watchedCmd === 'resume' && checkpointOpen)) {
        clearInterval(cmdWatchdog); cmdWatchdog = null; return;
      }
      if (++tries <= 10) send(watchedCmd);
      else { clearInterval(cmdWatchdog); cmdWatchdog = null; }
    }, 600);
  }

  // ------------------------------------------------------------ game -> shell events
  const events = [];
  function onLine(text) {
    events.push(text); if (events.length > 300) events.shift();
    lastEventAt = performance.now();
    const p = text.split('|');
    const kind = p[1];
    if (kind === 'ack') {
      try { Module.FS_unlink('/_savedata/bb_' + p[2]); } catch (e) { /* gone */ }
      if (cmdWatchdog && p[2] === watchedCmd) cmdAcked = true;
    } else if (kind === 'ready') {
      gameReady = true;
      if (!live) { hide('hud'); hide('checkpoint'); hide('result'); show('menu'); renderMenu(); }
    } else if (kind === 'play') {
      return;
    } else if (kind === 'land') {
      onLand(parseInt(p[2], 10) || 0, parseInt(p[3], 10) || 0);
    } else if (kind === 'dead') {
      onGameDead(parseInt(p[2], 10) || 0);
    }
  }

  /** A landing the game reports. The SERVER decides whether it survives. */
  async function onLand(score, tier) {
    if (!live || resultOpen || checkpointOpen || busy || score <= 0) return;
    if (ledges > 0 && score <= ledges) return;      // score can drop after a fall: ignore repeats
    const sinceLastMs = Math.round(performance.now() - lastLandingAt);
    lastLandingAt = performance.now();
    busy = true;
    try {
      const r = await api('/api/landing', { roundId, ledge: score, sinceLastMs });
      if (r.error) return;
      if (r.ledge != null) ledges = r.ledge;
      if (typeof r.zone === 'number') level = r.zone + 1;
      if (r.dead) { serverKilled(); return; }
      if (r.checkpoint) { openCheckpoint(r.checkpoint); return; }
      renderHud();
    } finally { busy = false; }
  }

  /** The server's hazard roll killed this run. */
  function serverKilled() {
    live = false;
    setBlocked(true);
    send('reset');
    $('canvas').classList.add('dimmed');
    deathTimer = setTimeout(() => showResult(false), DEATH_DELAY_MS);
  }

  /** The game itself reported a fall. */
  async function onGameDead(score) {
    if (!live || resultOpen) return;
    if (checkpointOpen) { stopTimer(); checkpointOpen = false; }
    live = false;
    ledges = Math.max(ledges, score);
    setBlocked(true);
    send('reset');
    $('canvas').classList.add('dimmed');
    deathTimer = setTimeout(() => showResult(false), DEATH_DELAY_MS);
  }

  // ------------------------------------------------------------ rendering
  function show(id) { const n = $(id); if (n) n.classList.remove('hidden'); }
  function hide(id) { const n = $(id); if (n) n.classList.add('hidden'); }

  function renderLadder() {
    const el = $('ladder'); el.innerHTML = '';
    ladder.forEach((item) => {
      const chip = document.createElement('span');
      chip.className = 'ladder-chip';
      chip.style.setProperty('--dot', item.color);
      chip.innerHTML = `<i class="dot"></i>${item.name} <b>${(item.multHundredths / 100).toFixed(2).replace(/\.?0+$/, '')}x</b>`;
      el.appendChild(chip);
    });
  }

  function renderMenu() {
    $('menu-balance').textContent = fmt(state.wallet);
    $('menu-best').textContent = ledgeText(state.bestLedges);
    $('menu-best-win').textContent = state.bestWin > 0 ? fmt(state.bestWin) : '—';
    const input = $('stake-input');
    if (input && document.activeElement !== input) input.value = state.stake ? String(state.stake) : '';
    const start = $('start-btn');
    const ok = Number.isInteger(state.stake) && state.stake >= 1000 && state.stake <= state.wallet;
    start.disabled = !ok;
    start.textContent = !state.stake ? 'ENTER A WAGER'
      : (state.stake < 1000 ? 'MIN WAGER UGX 1,000'
        : (state.stake > state.wallet ? 'INSUFFICIENT BALANCE' : `START CLIMB • ${fmt(state.stake)}`));
  }

  function renderHud() {
    $('hud-balance').textContent = fmt(state.wallet);
    $('hud-stake').textContent = fmt(activeStake || state.stake);
    const entry = ladder[Math.max(0, level - 1)];
    $('hud-level').textContent = level > 0 && entry ? entry.name : 'BOTTOM';
    $('hud-progress').textContent = ledgeText(ledges);
    $('hud-cashout').textContent = fmt(cashoutValue);
  }

  // ------------------------------------------------------------ run lifecycle
  async function startRun() {
    if (!state.stake || state.stake < 1000 || state.stake > state.wallet) return;
    clearTimeout(deathTimer);
    const deviceId = localStorage.getItem('mateta-device') ||
      (localStorage.setItem('mateta-device', 'd' + Math.random().toString(36).slice(2, 9)),
       localStorage.getItem('mateta-device'));
    const r = await api('/api/start', { stake: state.stake, deviceId, inputEvents });
    if (r.error) { guardMessage(r.error); return; }
    roundId = r.round.roundId;
    state.wallet -= r.round.stake;
    activeStake = r.round.stake; cashoutValue = activeStake;
    level = 0; ledges = 0; live = true;
    checkpointOpen = false; resultOpen = false; inputEvents = 0;
    lastLandingAt = performance.now();
    stopTimer();
    hide('menu'); hide('result'); hide('checkpoint'); show('hud'); renderHud();
    setBlocked(false);
  }

  function openCheckpoint(cp) {
    const entry = ladder[cp.cp - 1];
    level = cp.cp;
    cashoutValue = cp.payout;
    checkpointOpen = true;
    sendUntilAck('freeze');
    setBlocked(true);
    $('cp-level').textContent = entry.name;
    $('cp-mult').textContent = (cp.multHundredths / 100).toFixed(2) + 'x';
    $('cp-value').textContent = fmt(cp.payout);
    $('cp-stars').textContent = `${ledgeText(ledges)} climbed`;
    const next = ladder[cp.cp];
    $('cp-next').textContent = next
      ? `Next: ${next.name} • ${(next.multHundredths / 100).toFixed(2)}x`
      : 'Final level • maximum multiplier';
    show('checkpoint'); renderHud(); startTimer(cp.deadlineAt);
  }

  function startTimer(serverDeadline) {
    stopTimer();
    const total = CP_SECONDS * 1000;
    deadlineAt = performance.now() + Math.min(total, Math.max(0, serverDeadline - Date.now()));
    const wrap = $('cp-timer-wrap'), bar = $('cp-timer-bar'), label = $('cp-timer');
    wrap.classList.remove('low');
    const tick = () => {
      const rem = Math.max(0, deadlineAt - performance.now());
      label.textContent = String(Math.ceil(rem / 1000));
      bar.style.width = `${(rem / total) * 100}%`;
      if (rem <= 3000) wrap.classList.add('low');
      if (rem <= 0) { stopTimer(); cashOut(true); }
    };
    tick(); timerInterval = setInterval(tick, 100);
  }
  function stopTimer() { if (timerInterval !== null) { clearInterval(timerInterval); timerInterval = null; } }

  async function cashOut(auto) {
    if (!checkpointOpen || !roundId) return;
    stopTimer(); checkpointOpen = false; live = false;
    const r = await api('/api/cashout', { roundId, mode: auto ? 'auto' : 'manual' });
    if (r.error) { serverResultFallback(); return; }
    state.wallet = r.balance;
    if (r.payout > state.bestWin) state.bestWin = r.payout;
    showResult(true, auto, r.payout);
    send('reset');
    $('canvas').classList.add('dimmed');
  }

  async function continueRun() {
    if (!checkpointOpen || !roundId) return;
    stopTimer(); checkpointOpen = false;
    hide('checkpoint');
    const r = await api('/api/continue', { roundId });
    if (r.error || r.state !== 'PLAYING') { renderHud(); return; }
    sendUntilAck('resume');
    setBlocked(false); renderHud();
  }

  function showResult(won, auto, payout) {
    stopTimer(); resultOpen = true; setBlocked(true);
    const t = $('res-title');
    t.classList.toggle('win', won); t.classList.toggle('lose', !won);
    t.textContent = won ? 'YOU WON' : 'YOU LOST';
    const amount = won ? (payout != null ? payout : cashoutValue) : activeStake;
    $('res-amount').textContent = (won ? '+' : '-') + fmt(amount);
    const entry = ladder[Math.max(0, level - 1)];
    $('res-sub').textContent = won
      ? `${entry.name} • ${(entry.multHundredths / 100).toFixed(2)}x  •  ${ledgeText(ledges)}${auto ? '  •  AUTO CASH-OUT' : ''}`
      : (ledges > 0 ? `Fell at ${entry.name} • ${ledgeText(ledges)}` : 'Fell at the first ledge');
    hide('hud'); hide('checkpoint'); show('result'); renderMenu();
  }

  function serverResultFallback() { live = false; setBlocked(true); showResult(false); }

  function playAgain() {
    resultOpen = false; hide('result'); show('menu'); renderMenu();
    $('canvas').classList.remove('dimmed');
    refreshMe();
  }

  function guardMessage(code) {
    const el = $('stake-note');
    if (!el) return;
    if (!code) { el.textContent = ''; return; }
    const map = {
      bad_stake: 'Wager must be a whole number of at least UGX 1,000.',
      insufficient_balance: 'Not enough balance for that wager.',
      round_active: 'A run is already live. Finish it first.',
      over_liability_cap: 'That wager exceeds the table limit. Lower it.',
      aggregate_cap: 'Table is busy. Try a smaller wager.',
    };
    el.textContent = map[code] || ('Cannot start: ' + code);
  }

  async function refreshMe() {
    const me = await api('/api/me');
    state.wallet = me.balance; state.locked = me.locked;
    state.bestLedges = me.bestLedges; state.bestWin = me.bestWin;
    if (!state.stake || state.stake > state.wallet) state.stake = 0;
    renderMenu();
  }

  // ------------------------------------------------------------ boot
  async function boot() {
    const table = await api('/api/table');
    ladder = (table.zones || []).map((z) => ({
      name: z.key, color: z.color, multHundredths: z.multHundredths,
    }));
    renderLadder();
    await refreshMe();
    const input = $('stake-input');
    if (input) input.addEventListener('input', () => {
      const v = parseInt(input.value.replace(/[^0-9]/g, ''), 10);
      state.stake = Number.isFinite(v) ? v : 0;
      guardMessage(null);
      renderMenu();
    });
  }

  $('start-btn').addEventListener('click', startRun);
  $('cashout-btn').addEventListener('click', () => cashOut(false));
  $('continue-btn').addEventListener('click', continueRun);
  $('again-btn').addEventListener('click', playAgain);

  // watchdog: keep the bunny unfrozen if the game goes silent mid-run
  let lastEventAt = performance.now(), healTries = 0;
  setInterval(() => {
    if (live && !checkpointOpen && !resultOpen && !cmdWatchdog &&
        performance.now() - lastEventAt > 2000) {
      if (healTries === 0) { sendUntilAck('resume'); healTries = 1; }
      else if (healTries === 1) { sendUntilAck('heal'); healTries = 2; }
      else { send('reset'); healTries = 0; }
    } else if (!live) { healTries = 0; }
  }, 1000);

  window.BBShell = {
    onLine, send, events,
    get snapshot() { return { live, level, ledges, checkpointOpen, resultOpen, blocked, gameReady, wallet: state.wallet, activeStake, cashoutValue, roundId }; },
  };

  boot().catch((e) => console.error('MATETA boot failed', e));
})();
