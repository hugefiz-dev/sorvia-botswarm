'use strict';

/*
 * BotManager — runs a bot swarm for load / optimization testing of a Minecraft
 * server you operate.
 *
 * Safety rails (abuse mitigation):
 *   - MAX_BOTS      : hard cap of 1000 concurrent bots.
 *   - MAX_DURATION  : hard cap of 1440 minutes / 24 h (the run still needs the
 *                     ownership confirmation in the UI before it may start).
 *   - Auto-stop     : the run tears itself down when the timer ends.
 *
 * This class lives on Electron's main thread and only coordinates: it checks
 * the config, decides who joins when, keeps the totals and the clock. The bots
 * themselves run on worker threads (engine/worker.js), so a large swarm uses
 * the machine's other cores and can never freeze the window.
 */

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');

const MAX_BOTS = 1000;
const MAX_DURATION_MIN = 1440; // 24 hours
const LOG_FLUSH_MS = 150;
// Bots per worker thread. More threads mean more CPU headroom but every thread
// loads its own copy of the protocol data, so small tests stay on one.
const BOTS_PER_WORKER = 50;
const MAX_WORKERS = 8;

const COUNTER_KEYS = ['connecting', 'online', 'ended', 'error', 'reconnects'];

class BotManager {
  constructor(emit) {
    this.emit = emit || (() => {});
    this.running = false;
    this.config = null;
    this.workers = [];        // { worker, counters, ids:Set }
    this.joinTimer = null;
    this.endTimer = null;
    this.statTimer = null;
    this.logTimer = null;
    this.startedAt = 0;
    this.counters = { target: 0, connecting: 0, online: 0, ended: 0, error: 0, reconnects: 0 };
    this._logBuf = [];
  }

  /* --------------------------- logging (batched) --------------------------- */
  log(level, msg, bot) { this._pushLogs([{ level, msg, bot: bot || null, ts: Date.now() }]); }
  _pushLogs(items) {
    for (const it of items) this._logBuf.push(it);
    if (this._logBuf.length > 400) this._flushLogs(); // avoid unbounded growth
  }
  _flushLogs() {
    if (!this._logBuf.length) return;
    const items = this._logBuf;
    this._logBuf = [];
    this.emit({ kind: 'logbatch', items });
  }

  pushStats() {
    const elapsed = this.running ? Date.now() - this.startedAt : 0;
    const totalMs = this.config ? this.config.durationMin * 60 * 1000 : 0;
    this.emit({
      kind: 'stat',
      data: {
        running: this.running,
        ...this.counters,
        elapsedMs: elapsed,
        totalMs,
        remainingMs: Math.max(0, totalMs - elapsed)
      }
    });
  }

  status() {
    return { running: this.running, counters: { ...this.counters }, startedAt: this.startedAt };
  }

  /* ------------------------------- start -------------------------------- */
  start(rawConfig) {
    if (this.running) return { ok: false, error: 'already-running' };
    const cfg = this._sanitize(rawConfig);
    if (cfg.error) return { ok: false, error: cfg.error };

    this.config = cfg;
    this.running = true;
    this.startedAt = Date.now();
    this.counters = { target: cfg.count, connecting: 0, online: 0, ended: 0, error: 0, reconnects: 0 };
    this._verHintShown = false;
    this._nextJoin = 1;
    this.workers = [];
    try {
      const n = this._workerCount(cfg.count);
      for (let i = 0; i < n; i++) this._spawnWorker(i);
    } catch (e) {
      this.running = false;
      for (const w of this.workers) w.worker.terminate();
      this.workers = [];
      return { ok: false, error: 'engine-load-failed: ' + e.message };
    }

    this.log('info', `Starting → ${cfg.host}:${cfg.port} | ${cfg.version || 'auto'} | ${cfg.count} bots | ${cfg.durationMin} min | join ${cfg.joinDelay === 0 ? 'all-at-once' : cfg.joinDelay + 's'} | ${this.workers.length} thread(s)`);
    this.emit({ kind: 'state', running: true });
    this._joinNext();
    this._armEnd();
    this.statTimer = setInterval(() => this.pushStats(), 1000);
    this.logTimer = setInterval(() => this._flushLogs(), LOG_FLUSH_MS);
    this.pushStats();
    return { ok: true };
  }

  _armEnd() {
    if (this.endTimer) clearTimeout(this.endTimer);
    const left = this.config.durationMin * 60 * 1000 - (Date.now() - this.startedAt);
    this.endTimer = setTimeout(() => {
      this.log('info', 'Duration reached — stopping all bots.');
      this.stopAll('duration-reached');
    }, Math.max(0, left));
  }

  /* ------------------------------- workers ------------------------------ */
  // Leave a couple of cores to the window and, on a one-machine setup, to the
  // Minecraft server itself.
  _workerCount(bots) {
    const cores = (os.availableParallelism ? os.availableParallelism() : os.cpus().length) || 2;
    return Math.max(1, Math.min(Math.ceil(bots / BOTS_PER_WORKER), MAX_WORKERS, cores - 2));
  }

  _spawnWorker(index) {
    const worker = new Worker(path.join(__dirname, 'engine', 'worker.js'), {
      workerData: { config: this.config },
      resourceLimits: { maxOldGenerationSizeMb: 4096 }
    });
    const slot = { worker, counters: {}, ids: new Set(), stopping: false };
    this.workers[index] = slot;
    worker.on('message', (m) => {
      if (m.t === 'logs') { if (this.running) this._pushLogs(m.items); }
      else if (m.t === 'count') { slot.counters = m.counters; this._sumCounters(); }
      else if (m.t === 'fatal') this._versionHint();
      else if (m.t === 'health' && this.onHealth) this.onHealth(index, m);
    });
    worker.on('error', (e) => { if (!slot.stopping) this.log('error', `bot thread ${index + 1}: ${e.message}`); });
    worker.on('exit', () => {
      if (slot.stopping || !this.running || this.workers[index] !== slot) return;
      // The thread died under us (out of memory, most likely). Its bots are
      // gone from the server; bring them back on a fresh thread.
      this.log('error', `bot thread ${index + 1} stopped unexpectedly — restarting its ${slot.ids.size} bots.`);
      const ids = [...slot.ids];
      this._spawnWorker(index);
      this._sumCounters();
      if (this.config.autoReconnect) for (const id of ids) this._connect(id);
    });
    return slot;
  }

  _connect(id) {
    // A slot number stays on its thread; a new one goes where it is quietest.
    let slot = this.workers.find((w) => w.ids.has(id));
    if (!slot) slot = this.workers.reduce((a, b) => (b.ids.size < a.ids.size ? b : a));
    slot.ids.add(id);
    slot.worker.postMessage({ t: 'connect', id });
  }

  _sumCounters() {
    if (!this.running) return;
    for (const k of COUNTER_KEYS) {
      let sum = 0;
      for (const w of this.workers) sum += w.counters[k] || 0;
      this.counters[k] = sum;
    }
  }

  /* --------------------------- join scheduler --------------------------- */
  // Join interval 0 → everybody at once (each thread still takes them one by
  // one); otherwise connect one, wait the interval, connect the next.
  _joinNext() {
    this.joinTimer = null;
    if (!this.running) return;
    const cfg = this.config;
    if (cfg.joinDelay === 0) {
      while (this._nextJoin <= cfg.count) this._connect(this._nextJoin++);
      return;
    }
    if (this._nextJoin > cfg.count) return;
    this._connect(this._nextJoin++);
    if (this._nextJoin <= cfg.count) this.joinTimer = setTimeout(() => this._joinNext(), cfg.joinDelay * 1000);
  }

  /* --------------------------- live update ------------------------------ */
  // Apply scenario / settings changes to a RUNNING test WITHOUT disconnecting
  // the bots. Restarts each bot's scenario loop with the new steps, adjusts
  // the duration timer, and scales the bot count up/down in place.
  update(rawCfg) {
    if (!this.running) return { ok: false, error: 'not-running' };
    const cfg = this._sanitize(rawCfg);
    if (cfg.error) return { ok: false, error: cfg.error };
    const old = this.config;
    // Host, port, version and prefix stay fixed for the run.
    const next = { ...cfg, host: old.host, port: old.port, version: old.version, usernamePrefix: old.usernamePrefix };
    this.config = next;
    this.counters.target = next.count;

    if (next.durationMin !== old.durationMin) {
      if (next.durationMin * 60 * 1000 <= Date.now() - this.startedAt) { this.stopAll('duration-reached'); return { ok: true }; }
      this._armEnd();
    }

    for (const w of this.workers) w.worker.postMessage({ t: 'update', config: next });

    const joined = this._nextJoin - 1; // slots 1..joined exist or are connecting
    if (next.count < joined) {
      for (const w of this.workers) {
        const ids = [...w.ids].filter((id) => id > next.count);
        for (const id of ids) w.ids.delete(id);
        if (ids.length) w.worker.postMessage({ t: 'drop', ids });
      }
      this._nextJoin = next.count + 1;
      this.log('info', `Live update: scaled down to ${next.count} bots.`);
    } else if (next.count > joined) {
      if (next.count > old.count) this.log('info', `Live update: scaled up to ${next.count} bots.`);
      try { for (let i = this.workers.length; i < this._workerCount(next.count); i++) this._spawnWorker(i); }
      catch (e) { this.log('warn', `could not add a bot thread: ${e.message}`); }
    }
    if (this.joinTimer) { clearTimeout(this.joinTimer); this.joinTimer = null; }
    this._joinNext();

    this.log('ok', 'Live update applied (bots stayed connected).');
    this.pushStats();
    return { ok: true };
  }

  _sanitize(c) {
    c = c || {};
    const host = String(c.host || '').trim();
    if (!host) return { error: 'no-host' };
    const port = parseInt(c.port, 10) || 25565;
    const version = String(c.version || '').trim() || false;

    let count = parseInt(c.count, 10) || 1;
    count = Math.max(1, Math.min(MAX_BOTS, count));

    let joinDelay = Number(c.joinDelay);
    if (!isFinite(joinDelay) || joinDelay < 0) joinDelay = 0;
    joinDelay = Math.min(joinDelay, 300);

    let viewDistance = parseInt(c.viewDistance, 10);
    if (!isFinite(viewDistance)) viewDistance = 4;
    viewDistance = Math.max(2, Math.min(32, viewDistance));

    let durationMin = Number(c.durationMin);
    if (!isFinite(durationMin) || durationMin <= 0) durationMin = 5;
    durationMin = Math.min(MAX_DURATION_MIN, durationMin);

    const usernamePrefix = (String(c.usernamePrefix || 'LoadBot').replace(/[^A-Za-z0-9_]/g, '') || 'LoadBot').slice(0, 10);
    const loopScenarios = c.loopScenarios !== false;
    const autoRespawn = c.autoRespawn !== false;
    const autoReconnect = c.autoReconnect !== false;
    const scenarios = Array.isArray(c.scenarios) ? c.scenarios : [];

    return { host, port, version, count, joinDelay, viewDistance, durationMin,
      usernamePrefix, loopScenarios, autoRespawn, autoReconnect, scenarios };
  }

  /* ------------------------------- stop --------------------------------- */
  stopAll(reason) {
    if (!this.running) return;
    this.running = false;
    for (const t of [this.joinTimer, this.endTimer]) if (t) clearTimeout(t);
    this.joinTimer = null; this.endTimer = null;
    if (this.statTimer) { clearInterval(this.statTimer); this.statTimer = null; }
    if (this.logTimer) { clearInterval(this.logTimer); this.logTimer = null; }

    // Each thread disconnects its bots and exits, which hands all of its
    // memory back at once. One that does not answer is cut off.
    for (const w of this.workers) {
      w.stopping = true;
      try { w.worker.postMessage({ t: 'stop', reason }); } catch (_) {}
      const cut = setTimeout(() => { w.worker.terminate(); }, 4000);
      w.worker.once('exit', () => clearTimeout(cut));
    }
    this.workers = [];

    this.log('info', `All bots stopped (${reason || 'stopped'}).`);
    this.counters.online = 0;
    this.counters.connecting = 0;
    this._flushLogs();
    this.pushStats();
    this.emit({ kind: 'state', running: false });
    this.emit({ kind: 'done', reason: reason || 'stopped' });
  }

  _versionHint() {
    if (this._verHintShown || !this.running) return;
    this._verHintShown = true;
    this.log('warn', 'This Minecraft version is not supported by the bot engine yet (newest supported is 26.1). Fixes: (1) install ViaVersion + ViaBackwards on your test server and select 26.1 in the app, or (2) test a server on 26.1 or older. Newer versions become available via a library update (npm update) once PrismarineJS ships support.');
    this.log('warn', 'Bu MC sürümü bot motoru tarafından henüz desteklenmiyor (en yeni 26.1). Çözüm: sunucuna ViaVersion+ViaBackwards kurup uygulamada 26.1 seç, ya da 26.1 ve altı bir sunucu test et. Yeni sürümler kütüphane güncellenince (npm update) gelir.');
    this.stopAll('unsupported-version');
  }
}

module.exports = BotManager;
