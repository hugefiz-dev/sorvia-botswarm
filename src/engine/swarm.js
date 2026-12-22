'use strict';

/*
 * swarm.js — the bots of one worker thread: connecting, reconnecting, scenarios.
 *
 * BotManager (main thread) splits a test over a few of these. Everything here
 * is per bot; global matters (join schedule, duration, totals) live up there.
 */

const { performance } = require('perf_hooks');
const { Ticker } = require('./ticker');
const { LeanClient, infoFor, clientCommand } = require('./net');
const { createBody } = require('./body');
const { Planner } = require('./pathfind');
const { Pilot } = require('./pilot');
const { hasLocatorBar } = require('../advisor');

const RECONNECT_MAX_BACKOFF_MS = 15000;
// A scenario lap never runs faster than this. Without it a list of instant
// steps (a single chat step, say) spins the event loop with no breathing room,
// which gets the bots kicked for spam.
const MIN_SCENARIO_LAP_MS = 1000;
// Above this many bots, only the first few slots narrate their movement steps —
// otherwise the console drowns in per-step chatter.
const LOG_SAMPLE_FROM = 10;
const LOG_SAMPLE_SLOTS = 5;
const LOCATOR_TIP_FROM = 50;
const PLAN_BUDGET_MS = 5;   // path planning per wake-up (every 4-16 ms)

// mineflayer features no scenario uses. Every one of them is another set of
// listeners and another copy of its state per bot.
const UNUSED_PLUGINS = ['anvil', 'bed', 'block_actions', 'book', 'boss_bar', 'breath', 'chest', 'command_block',
  'craft', 'creative', 'digging', 'enchantment_table', 'experience', 'explosion', 'fishing', 'furnace', 'generic_place',
  'particle', 'place_block', 'place_entity', 'rain', 'ray_trace', 'scoreboard', 'sound', 'spawn_point', 'tablist',
  'team', 'time', 'title', 'villager'];

const VERSION_ERROR = /no data available for version|unsupported protocol version|unknown version|unsupported version|is not supported/i;

class Swarm {
  // hooks: { log(level, msg, bot), count(counters), fatal() }
  constructor(config, hooks) {
    this.config = config;
    this.hooks = hooks;
    this.running = true;
    this.slots = new Map(); // id -> rec
    this.counters = { connecting: 0, online: 0, ended: 0, error: 0, reconnects: 0 };
    this.ticker = new Ticker();
    this.planner = new Planner();
    this.ticker.idle = () => this.planner.work(PLAN_BUDGET_MS);
    this.faults = new Map();
    this.mineflayer = require('mineflayer');
    this.plugins = { physics: createBody(this.ticker, (e, bot) => this._fault(e, bot)) };
    for (const name of UNUSED_PLUGINS) this.plugins[name] = false;
    this.version = config.version || null; // resolved once, shared by every bot
    this.resolving = null;
    this.probe = { seq: 0, sentAt: 0, timer: setInterval(() => this._probe(), 1500) };
    this.echo = { sentAt: 0, silent: 0, turn: 0, timer: setTimeout(() => this._echo(), 1000) };
  }

  // Asks for the statistics (what the vanilla client does when that screen is
  // opened) because only the server's main thread can answer: the ticker learns
  // from the delay when the server is busy. A few times a second for a start,
  // then one every now and then, taking turns among the bots.
  _echo() {
    const e = this.echo;
    e.timer = null;
    if (!this.running) return;
    if (e.sentAt && performance.now() - e.sentAt > 1000) { e.sentAt = 0; if (++e.silent >= 5) return; } // this server does not answer
    if (!e.sentAt) {
      const recs = [...this.slots.values()].filter((r) => r.state === 'online' && r.bot && r.bot.placed && r.bot._client.state === 'play');
      if (recs.length) {
        const c = recs[e.turn++ % recs.length].bot._client;
        c.onEcho = (at) => { if (e.sentAt) { this.ticker.echo(e.sentAt, at); e.sentAt = 0; e.silent = 0; } };
        e.sentAt = performance.now();
        try { clientCommand(c, 1); } catch (_) { e.sentAt = 0; }
      }
    }
    e.timer = setTimeout(() => this._echo(), this.ticker.echoes < 80 ? 90 + Math.random() * 60 : 400 + Math.random() * 200);
  }

  // Times a round trip through one of the bots, for the ticker's rhythm. This is
  // the packet the vanilla client's own network graph uses (1.20.2+); before
  // that the TCP handshake has to do.
  _probe() {
    if (this.probe.seq > 6 && ++this.probe.seq % 8) return; // settled: now and then is enough
    for (const rec of this.slots.values()) {
      const c = rec.state === 'online' && rec.bot && rec.bot._client;
      if (!c || c.state !== 'play') continue;
      if (!infoFor(c.version).canPing) { clearInterval(this.probe.timer); return; }
      if (!rec.probed) {
        rec.probed = true;
        c.on('ping_response', () => { if (this.probe.sentAt) this.ticker.trip(performance.now() - this.probe.sentAt); this.probe.sentAt = 0; });
      }
      this.probe.seq++;
      this.probe.sentAt = performance.now();
      c.write('ping_request', { id: [0, this.probe.seq] });
      return;
    }
  }

  log(level, msg, bot) { this.hooks.log(level, msg, bot || null); }

  // An unexpected error inside one bot is reported once per kind, not per tick.
  _fault(e, bot) {
    const key = String(e && e.message).slice(0, 80), n = (this.faults.get(key) || 0) + 1;
    this.faults.set(key, n);
    if (n === 1) this.log('warn', `internal: ${key}`, bot && bot.username);
  }

  /* ------------------------- connect / reconnect ------------------------ */
  // Auto-detect asks the server for its version once instead of once per bot.
  _resolveVersion() {
    if (this.version) return Promise.resolve(this.version);
    if (!this.resolving) {
      const { host, port } = this.config;
      this.resolving = new Promise((resolve) => {
        require('minecraft-protocol').ping({ host, port, version: false }, (err, res) => {
          try {
            const known = require('minecraft-data').postNettyVersionsByProtocolVersion.pc[res.version.protocol];
            resolve(!err && known && known[0] ? known[0].minecraftVersion : null);
          } catch (_) { resolve(null); }
        });
      }).then((v) => { this.version = v; this.resolving = null; return v; });
    }
    return this.resolving;
  }

  connect(id) {
    if (!this.running) return;
    this._connectSlot(id).catch((e) => this._fault(e));
  }

  async _connectSlot(id) {
    const cfg = this.config;
    let rec = this.slots.get(id);
    if (!rec) {
      rec = {
        id, username: `${cfg.usernamePrefix}_${String(id).padStart(3, '0')}`,
        state: 'connecting', timers: new Set(), origin: null, pilot: null,
        attempts: 0, gen: 0, restartOnSpawn: false, intentional: false, countedOnline: false
      };
      this.slots.set(id, rec);
    }
    rec.intentional = false;
    rec.attempts++;
    this.counters.connecting++;
    this.log('info', rec.attempts > 1 ? `Connecting… (try ${rec.attempts})` : 'Connecting…', rec.username);
    const version = await this._resolveVersion();
    if (!this.running || rec.intentional) { this.counters.connecting--; return; }

    let bot;
    const dialled = performance.now();
    try {
      bot = this.mineflayer.createBot({
        host: cfg.host, port: cfg.port, username: rec.username,
        version: version || false, auth: 'offline',
        viewDistance: cfg.viewDistance, clientSettings: { viewDistance: cfg.viewDistance },
        checkTimeoutInterval: 30000, hideErrors: true, logErrors: false,
        respawn: false, // ours: see the death handler
        Client: LeanClient, plugins: { ...this.plugins }
      });
    } catch (err) {
      this.counters.connecting = Math.max(0, this.counters.connecting - 1);
      this.counters.error++;
      this.log('error', `create failed: ${err.message}`, rec.username);
      if (VERSION_ERROR.test(err.message)) { rec.fatal = true; this.hooks.fatal(); }
      this._scheduleReconnect(rec);
      return;
    }
    rec.bot = bot;
    rec.probed = false;
    bot._client.once('connect', () => { this.ticker.trip(performance.now() - dialled); });
    this._wire(rec, bot);
  }

  _wire(rec, bot) {
    bot.once('login', () => this.log('info', 'Logged in.', rec.username));

    // Resource packs: answer the server's request without downloading the file.
    // Many servers hold every joining player on a loading screen until the
    // client confirms the pack, so the bots must reply or they never spawn —
    // but pulling the pack once per bot would only measure our own bandwidth
    // and RAM, not the server. See _ackResourcePack().
    const onPack = (packet) => this._ackResourcePack(bot, rec, packet);
    bot._client.on('resource_pack_send', onPack); // up to 1.20.2
    bot._client.on('add_resource_pack', onPack);  // 1.20.3+ (packet was renamed)

    bot.on('spawn', () => {
      // Fires on first spawn AND after each respawn.
      if (!rec.countedOnline) {
        this.counters.connecting = Math.max(0, this.counters.connecting - 1);
        this.counters.online++;
        rec.countedOnline = true;
      }
      rec.state = 'online';
      rec.attempts = Math.min(rec.attempts, 1);
      rec.origin = null; // taken from the first position the server settles us on
      if (!rec.pilot) rec.pilot = new Pilot(bot, this.planner, () => this._loadedRadius(), (msg) => this._logMove(rec, 'info', msg));
      else rec.pilot.halt();

      if (rec.id === 1 && !rec.chunkChecked) {
        this._checkChunks(rec, bot);
        if (this.config.count >= LOCATOR_TIP_FROM && hasLocatorBar(bot.version)) {
          this.log('info', 'Tip: with this many players the 1.21.6+ locator bar is often what lags the server and raises ping. Try "/gamerule locator_bar false" (before 1.21.11: locatorBar) and compare.');
          this.log('info', 'İpucu: bu kadar oyuncuda sunucuyu kasan ve pingi yükselten çoğu zaman 1.21.6+ ile gelen konum çubuğudur. "/gamerule locator_bar false" (1.21.11 öncesi: locatorBar) yazıp farkı karşılaştır.');
        }
      }

      const wasRestart = rec.restartOnSpawn;
      rec.restartOnSpawn = false;
      this.log('ok', wasRestart ? 'Respawned — restarting scenario.' : 'Spawned in world.', rec.username);
      this._startScenarios(rec);
    });

    bot.on('death', () => {
      this.log('warn', 'Died.', rec.username);
      this._cancel(rec);
      if (this.config.autoRespawn && this.running) {
        rec.restartOnSpawn = true;
        try { clientCommand(bot._client, 0); } catch (_) {}
      }
    });

    bot.on('kicked', (reason) => this.log('warn', `Kicked: ${cleanReason(reason)}`, rec.username));

    bot.on('error', (err) => {
      this.counters.error++;
      this.log('error', `${err.code || 'ERR'}: ${err.message}`, rec.username);
      if (VERSION_ERROR.test(err.message)) { rec.fatal = true; this.hooks.fatal(); }
    });

    bot.once('end', (reason) => {
      if (rec.bot !== bot) return;
      if (rec.countedOnline) this.counters.online = Math.max(0, this.counters.online - 1);
      else this.counters.connecting = Math.max(0, this.counters.connecting - 1);
      rec.countedOnline = false;
      rec.state = 'ended';
      this._cancel(rec);
      rec.pilot = null;
      rec.bot = null;
      // A "reconnect" scenario step asked for this disconnect: rejoin on its
      // own schedule, independent of the resilience/backoff logic.
      if (rec.rejoin && this.running) {
        rec.rejoin = false;
        rec.attempts = 0; // a planned rejoin isn't a failure — no backoff
        const ms = rec.rejoinDelayMs || 3000;
        this.log('info', `Scenario reconnect: rejoining in ${Math.round(ms / 1000)}s…`, rec.username);
        this._later(rec, ms, () => this.connect(rec.id));
        return;
      }
      if (rec.intentional || !this.running) { this.counters.ended++; return; }
      this.log('info', `Disconnected (${reason || 'end'}).`, rec.username);
      this._scheduleReconnect(rec);
    });
  }

  _scheduleReconnect(rec) {
    if (rec.fatal || !this.running || !this.config.autoReconnect) { this.counters.ended++; return; }
    const backoff = Math.min(RECONNECT_MAX_BACKOFF_MS, 1000 * Math.pow(2, Math.min(rec.attempts, 4)));
    this.counters.reconnects++;
    this.log('info', `Reconnecting in ${Math.round(backoff / 1000)}s (try ${rec.attempts})…`, rec.username);
    this._later(rec, backoff, () => this.connect(rec.id));
  }

  _later(rec, ms, fn) {
    const t = setTimeout(() => { rec.timers.delete(t); fn(); }, Math.max(0, ms));
    rec.timers.add(t);
  }

  // Stops whatever the bot is doing; pending waits never resume.
  _cancel(rec) {
    rec.gen++;
    for (const t of rec.timers) clearTimeout(t);
    rec.timers.clear();
    if (rec.pilot) rec.pilot.halt();
  }

  // For the first bot, report how many chunk columns the server actually sent
  // for the requested view distance.
  _checkChunks(rec, bot) {
    rec.chunkChecked = true;
    const t = setTimeout(() => {
      if (!this.running || rec.bot !== bot || !bot.terrain) return;
      const vd = this.config.viewDistance, expected = (2 * vd + 1) * (2 * vd + 1);
      this.log('ok', `Chunk check: view-distance=${vd} → server sent ${bot.terrain.columns.size} chunk columns (at least ${expected} expected, newer servers add a margin; the server's own view-distance may cap this).`, rec.username);
    }, 6000);
    if (t.unref) t.unref();
  }

  /* ----------------------- resource pack (no download) ------------------ */
  // Walk the server through the same status sequence a real client reports —
  // ACCEPTED → (DOWNLOADED) → SUCCESSFULLY_LOADED — without fetching the file.
  // That releases the server's "waiting for resource pack" join gate, which is
  // what actually blocks a swarm from spawning, while keeping every bot's
  // memory and bandwidth free for the load test itself.
  _ackResourcePack(bot, rec, packet) {
    // During the configuration phase mineflayer answers the pack itself
    // (accepted + loaded, no download). Answering a second time can get the bot
    // kicked for an unexpected packet, so leave that phase to it.
    if (bot._client && bot._client.state === 'configuration') {
      this._logMove(rec, 'info', 'Resource pack: confirmed during configuration (nothing downloaded).');
      return;
    }
    const send = (result) => {
      if (!bot || !bot._client) return;
      // Unknown keys are ignored by the packet serializer, so one payload fits
      // every protocol: old versions want `hash`, 1.20.3+ wants `uuid`.
      try {
        bot._client.write('resource_pack_receive', { uuid: packet && packet.uuid, hash: (packet && packet.hash) || '', result });
      } catch (_) {}
    };
    const proto = bot.protocolVersion || (bot._client && bot._client.protocolVersion) || 0;
    send(3); // ACCEPTED
    // Not in rec.timers: a respawn or live update must not swallow the answer.
    setTimeout(() => {
      if (proto >= 765) send(4); // DOWNLOADED — only exists from 1.20.3 on
      setTimeout(() => {
        send(0); // SUCCESSFULLY_LOADED — the server stops waiting for us
        this._logMove(rec, 'info', 'Resource pack: reported as loaded (nothing downloaded).');
      }, 60 + Math.floor(Math.random() * 120));
    }, 40 + Math.floor(Math.random() * 80));
  }

  // Per-step movement chatter, sampled: with hundreds of bots the console can't
  // keep up with every bot narrating every step.
  _logMove(rec, level, msg) {
    if (this.config.count <= LOG_SAMPLE_FROM || rec.id <= LOG_SAMPLE_SLOTS) this.log(level, msg, rec.username);
  }

  // How far from a bot it is safe to plan: beyond the chunks the server has
  // actually sent there is no terrain to walk on.
  _loadedRadius() { return loadedRadius(this.config.viewDistance); }

  /* --------------------------- scenario engine -------------------------- */
  _startScenarios(rec) {
    rec.gen++;
    this._runScenarios(rec, rec.gen).catch((e) => this.log('warn', `scenario: ${e.message}`, rec.username));
  }

  async _runScenarios(rec, gen) {
    const cfg = this.config;
    // Only a roam may carry over from what the bot was doing before.
    if (!cfg.scenarios.some((s) => s && s.type === 'roam') || (rec.pilot.mode && rec.pilot.mode.type !== 'roam')) rec.pilot.halt();
    if (!cfg.scenarios.length) return;
    // Everybody starting on the same tick looks (and loads) like a parade.
    await this._sleep(rec, Math.random() * 700);
    while (this._alive(rec, gen) && !rec.bot.placed) await this._sleep(rec, 50);
    do {
      const lapStart = Date.now();
      for (const step of cfg.scenarios) {
        if (!this._alive(rec, gen)) return;
        try { await this._runStep(rec, gen, step); }
        catch (err) { this.log('warn', `step "${step.type}": ${err.message}`, rec.username); }
      }
      if (!this._alive(rec, gen) || !cfg.loopScenarios) break;
      const lap = Date.now() - lapStart;
      if (lap < MIN_SCENARIO_LAP_MS) await this._sleep(rec, MIN_SCENARIO_LAP_MS - lap);
    } while (this._alive(rec, gen) && cfg.loopScenarios);
    if (this._alive(rec, gen)) rec.pilot.halt();
  }

  _alive(rec, gen) { return this.running && rec.gen === gen && rec.state === 'online' && !!rec.bot; }
  _sleep(rec, ms) { return new Promise((resolve) => this._later(rec, ms, resolve)); }

  async _runStep(rec, gen, step) {
    const bot = rec.bot, pilot = rec.pilot, type = step && step.type;

    // Roaming carries on across a chat message and into the next roam step;
    // every other step wants the bot to stand where it is.
    if (type === 'roam') {
      const radius = Math.max(1, Math.min(256, Number(step.radius) || 100));
      const s = Math.max(1, Number(step.seconds) || 10);
      this._logMove(rec, 'info', `roam r=${radius} ${s}s`);
      if (!rec.origin) rec.origin = bot.entity.position.clone();
      pilot.roam(rec.origin, radius);
      await this._sleep(rec, s * 1000);
      return;
    }
    if (type === 'chat') {
      const text = expandChat(String(step.text || ''), bot).slice(0, 256);
      if (text) { this._logMove(rec, 'info', `chat: ${text}`); try { bot.chat(text); } catch (_) {} }
      return;
    }
    if (type === 'goto') {
      const x = Math.floor(Number(step.x) || 0), y = Math.floor(Number(step.y) || 0), z = Math.floor(Number(step.z) || 0);
      this._logMove(rec, 'info', `goto ${x} ${y} ${z}`);
      const res = await pilot.goto(x, y, z);
      if (res === 'no-route') this._logMove(rec, 'warn', 'goto: no route found, giving up on this pass');
      return;
    }
    pilot.halt();
    if (type === 'wait') {
      const s = Math.max(0, Number(step.seconds) || 0);
      this._logMove(rec, 'info', `wait ${s}s`);
      await this._sleep(rec, s * 1000);
      return;
    }
    if (type === 'jump') {
      const s = Math.max(0, Number(step.seconds) || 2);
      this._logMove(rec, 'info', `jump ${s}s`);
      const end = Date.now() + s * 1000;
      while (Date.now() < end && this._alive(rec, gen)) {
        bot.setControlState('jump', true);
        await this._sleep(rec, 500);
        bot.setControlState('jump', false);
        await this._sleep(rec, 400);
      }
      return;
    }
    if (type === 'look') {
      const s = Math.max(0, Number(step.seconds) || 3);
      this._logMove(rec, 'info', `look around ${s}s`);
      const end = Date.now() + s * 1000;
      while (Date.now() < end && this._alive(rec, gen)) {
        bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.6, false);
        await this._sleep(rec, 800);
      }
      return;
    }
    if (type === 'reconnect') {
      const s = Math.max(0, Number(step.seconds != null ? step.seconds : 3));
      rec.rejoinDelayMs = s * 1000;
      rec.rejoin = true;
      rec.gen++; // cancel this scenario loop; the fresh join starts a new one
      this.log('info', `reconnect: leaving the server, back in ${s}s`, rec.username);
      try { bot.quit('scenario-reconnect'); } catch (_) { try { bot.end(); } catch (_) {} }
      return;
    }
    if (type === 'chestclick') return this._chestClick(rec, gen, Math.max(0, Number(step.slot) || 0));
    this.log('warn', `unknown step: ${type}`, rec.username);
  }

  async _chestClick(rec, gen, slot) {
    const bot = rec.bot;
    // If a container/GUI is already open, click it; otherwise wait for one to
    // open (e.g. the server opens a menu) for up to 10s, then click the slot.
    let win = bot.currentWindow;
    if (!win) {
      this.log('info', 'chest: waiting for a window to open…', rec.username);
      win = await new Promise((resolve) => {
        const finish = (w) => { clearTimeout(to); rec.timers.delete(to); bot.removeListener('windowOpen', finish); resolve(w || null); };
        const to = setTimeout(finish, 10000, null);
        rec.timers.add(to);
        bot.on('windowOpen', finish);
      });
    }
    if (!win || !this._alive(rec, gen)) { this.log('warn', 'chest: no window opened.', rec.username); return; }
    this.log('info', `chest: clicking slot ${slot}`, rec.username);
    try { await bot.clickWindow(slot, 0, 0); }
    catch (e) { this.log('warn', `chest click failed: ${e.message}`, rec.username); }
  }

  /* --------------------------- live update / stop ----------------------- */
  update(config) {
    this.config = config;
    for (const rec of this.slots.values()) {
      if (rec.state !== 'online' || !rec.bot) continue;
      // Timers only: a bot that keeps roaming keeps walking while it switches.
      rec.gen++;
      for (const t of rec.timers) clearTimeout(t);
      rec.timers.clear();
      this._startScenarios(rec);
    }
  }

  drop(ids) {
    for (const id of ids) {
      const rec = this.slots.get(id);
      if (!rec) continue;
      rec.intentional = true;
      this._cancel(rec);
      if (rec.countedOnline) this.counters.online = Math.max(0, this.counters.online - 1);
      else if (rec.bot) this.counters.connecting = Math.max(0, this.counters.connecting - 1);
      const bot = rec.bot;
      rec.bot = null;
      try { if (bot) bot.quit('scaled-down'); } catch (_) {}
      this.slots.delete(id);
    }
  }

  stop(reason) {
    this.running = false;
    for (const rec of this.slots.values()) {
      rec.intentional = true;
      this._cancel(rec);
      // Let mineflayer tear itself down; nulling a live bot's internals races
      // its own callbacks and crashes.
      try { if (rec.bot) rec.bot.quit(reason || 'stopped'); } catch (_) { try { rec.bot.end(); } catch (_) {} }
      rec.bot = null; rec.pilot = null;
    }
    this.slots.clear();
    clearInterval(this.probe.timer);
    clearTimeout(this.echo.timer);
    this.ticker.stop();
    this.ticker.idle = null;
  }
}

/* --------------------------------- helpers -------------------------------- */
function loadedRadius(viewDistance) { return Math.max(16, (viewDistance || 4) * 16 - 16); }

// Placeholders a chat step may use: {coordinates} (or {coords}) expands to
// "x y z" at the moment the line is sent, {x} / {y} / {z} to a single axis.
function expandChat(text, bot) {
  if (text.indexOf('{') === -1) return text;
  const p = bot && bot.entity && bot.entity.position;
  const n = (v) => (p ? String(Math.floor(v)) : '?');
  return text
    .replace(/{coord(?:inate)?s?}/gi, p ? `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}` : '?')
    .replace(/{x}/gi, n(p && p.x))
    .replace(/{y}/gi, n(p && p.y))
    .replace(/{z}/gi, n(p && p.z));
}

function cleanReason(reason) {
  try {
    if (typeof reason === 'string') { const j = JSON.parse(reason); return j.text || j.translate || reason; }
    if (reason && reason.text) return reason.text;
    // 1.20.3+ sends the reason as NBT: dig out the readable parts.
    if (reason && reason.type) {
      const j = require('prismarine-nbt').simplify(reason);
      return typeof j === 'string' ? j : (j.text || j.translate || JSON.stringify(j));
    }
  } catch (_) {}
  return typeof reason === 'string' ? reason : JSON.stringify(reason);
}

module.exports = { Swarm, loadedRadius, expandChat };
