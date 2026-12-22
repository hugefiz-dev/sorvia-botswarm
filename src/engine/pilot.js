'use strict';

/*
 * pilot.js — decides where a bot goes next.
 *
 * Roaming and long walks are both a chain of legs. The next leg is planned from
 * the end of the current one while the bot is still walking it and is joined on
 * seamlessly, so a bot only ever stands still when the scenario says so.
 */

const { performance } = require('perf_hooks');
const { Search, cellAt } = require('./pathfind');
const { Mover } = require('./mover');

const PLAN_AHEAD = 12;        // start planning with this many blocks left to walk
const ROAM_NODES = 1600;
const GOTO_NODES = 14000;

class Pilot {
  constructor(bot, planner, loadedRadius, note) {
    this.bot = bot;
    this.planner = planner;
    this.loadedRadius = loadedRadius; // () => blocks around the bot the server keeps loaded
    this.note = note || (() => {});
    this.mover = new Mover(bot);
    this.mode = null;
    this.job = null;
    this.holdUntil = 0;
    this.blockedAt = null;
    this.mover.onTick = () => this._feed();
    this.mover.onEnd = (why) => this._ended(why);
  }

  /* ------------------------------- commands ------------------------------ */
  // Keeps going until halt() or another command, so back-to-back roam steps
  // flow into each other without a pause.
  roam(origin, radius) {
    if (this.mode && this.mode.type === 'roam') { this.mode.origin = origin; this.mode.radius = radius; return; }
    this.halt();
    this.mode = { type: 'roam', origin, radius, tries: 0, rounds: 0, stuck: 0 };
  }
  // Resolves to 'ok', 'no-route' or 'cancelled'.
  goto(x, y, z) {
    this.halt();
    return new Promise((resolve) => {
      this.mode = { type: 'goto', x: x + 0.5, y, z: z + 0.5, fails: 0, final: false, waitForTail: false, safe: false, announced: false, resolve };
    });
  }
  halt() {
    const m = this.mode;
    this.mode = null;
    if (this.job) { this.job.cancelled = true; this.job = null; }
    this.holdUntil = 0;
    this.mover.clear();
    this.mover.release();
    if (m && m.resolve) m.resolve('cancelled');
  }
  _finish(result) { const done = this.mode.resolve; this.mode.resolve = null; this.halt(); done(result); }

  /* ------------------------------- planning ------------------------------ */
  _feed() {
    const m = this.mode;
    if (!m || this.job) return;
    const now = performance.now();
    if (now < this.holdUntil) return;
    const ent = this.bot.entity, active = this.mover.active;
    if (active) {
      if ((m.type === 'goto' && (m.final || m.waitForTail)) || this.mover.remaining() > PLAN_AHEAD) return;
    } else if (!ent.onGround && !ent.isInWater && !this._onLadder(ent)) return; // still falling
    const tail = this.mover.tail;
    const cell = tail ? tail.cell : cellAt(this.bot.terrain, ent.position);
    if (!cell) { this.holdUntil = now + 300; return; }
    const from = tail || { x: ent.position.x, z: ent.position.z, h: ent.position.y };
    const plan = m.type === 'roam' ? this._roamGoal(m, from, tail) : this._gotoGoal(m, from);
    const search = new Search(this.bot.terrain, cell, plan.goal, plan.opts);
    this.job = this.planner.request(search, !active, (s) => {
      this.job = null;
      if (this.mode !== m || !this.bot.entity) return;
      const p = this.bot.entity.position;
      // The bot may have reached the tail meanwhile; it then starts from where it is.
      const start = tail || { x: p.x, z: p.z, h: p.y };
      if (this.mover.active && this.mover.tail !== tail) return;
      const found = s.status === 'found';
      if (s.status !== 'none' && !(plan.final && found) && s.trapped()) {
        // A one-way ticket into a pit: look for another way.
        if (m.type === 'roam') m.tries = Math.min(m.tries + 1, 9);
        else if (!m.safe) m.safe = true;
        else { m.safe = false; this._gotoResult(m, s, plan, [], !!tail); }
        return;
      }
      const route = s.status === 'none' ? [] : s.path(start);
      if (m.type === 'roam') this._roamResult(m, start, route, found);
      else this._gotoResult(m, s, plan, route, !!tail);
    });
  }
  _onLadder(ent) {
    const p = ent.position, s = this.bot.terrain.at(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    return !!s && s.kind === 4;
  }

  _roamGoal(m, from, tail) {
    const reach = Math.max(2, Math.min(m.radius, this.loadedRadius() - 8, 40));
    const near = Math.min(9, reach * 0.6);
    // People keep going roughly where they were heading; only look further
    // round when that way turned out to be blocked.
    let heading;
    if (tail) {
      const r = this.mover.route, a = r.length > 1 ? r[r.length - 2] : this.bot.entity.position;
      heading = Math.atan2(tail.z - a.z, tail.x - a.x);
    } else heading = Math.atan2(-Math.cos(this.bot.entity.yaw), -Math.sin(this.bot.entity.yaw));
    const spread = Math.min(Math.PI, 0.8 + m.tries * 0.55 + (m.stuck ? 1.6 : 0));
    const p = this.bot.entity.position, lim = this.loadedRadius();
    let gx = m.origin.x, gz = m.origin.z;
    for (let k = 0; k < 14; k++) {
      const a = heading + (Math.random() * 2 - 1) * Math.min(Math.PI, spread + k * 0.15);
      const len = near + Math.random() * (reach - near) * (m.tries > 3 ? 0.4 : 1);
      const x = from.x + Math.cos(a) * len, z = from.z + Math.sin(a) * len;
      if (Math.hypot(x - m.origin.x, z - m.origin.z) <= m.radius && Math.hypot(x - p.x, z - p.z) <= lim) { gx = x; gz = z; break; }
    }
    // Surrounded by water: swim for it rather than pace up and down the shore.
    return { goal: { x: gx, z: gz, r: 1.6 }, opts: { maxNodes: ROAM_NODES, swim: m.tries >= 3 } };
  }
  _roamResult(m, start, route, found) {
    const last = route[route.length - 1];
    const gain = last ? Math.hypot(last.x - start.x, last.z - start.z) : 0;
    // A route that ends short of its goal is a dead end; take one only when
    // nothing better turns up.
    if (gain < Math.min(found || m.tries >= 6 ? 3 : 10, m.radius * 0.5)) {
      if (++m.tries >= 10) { // walled in: look again in a moment
        m.tries = 0; m.rounds++;
        this.holdUntil = performance.now() + 1200;
        if (m.rounds === 2) this.note('roam: no way out from here yet, still trying');
        if (m.rounds >= 3) { m.rounds = 0; const p = this.bot.entity.position; m.origin = { x: p.x, y: p.y, z: p.z }; }
      }
      return;
    }
    m.tries = 0; m.rounds = 0;
    if (!this.mover.active) this.mover.run = Math.random() < 0.8;
    this.mover.extend(route);
  }

  _gotoGoal(m, from) {
    const p = this.bot.entity.position, lim = this.loadedRadius();
    const dist = Math.hypot(m.x - from.x, m.z - from.z);
    if (Math.hypot(m.x - p.x, m.z - p.z) > lim) {
      // The target is outside the terrain the server has sent so far: head for
      // the edge of it, more arrives on the way.
      if (!m.announced) { m.announced = true; this.note(`goto: ${Math.round(dist)} blocks away — walking there in stretches (loaded area ≈${lim} blocks).`); }
      const room = Math.max(8, lim - Math.hypot(from.x - p.x, from.z - p.z)), k = Math.min(1, room / dist);
      return { goal: { x: from.x + (m.x - from.x) * k, z: from.z + (m.z - from.z) * k, r: 4 }, opts: { maxNodes: GOTO_NODES, swim: m.fails > 0, safe: m.safe }, final: false };
    }
    // The exact spot first, then "close enough" rather than giving up.
    const goal = m.fails < 2 ? { x: m.x, z: m.z, r: 0.8, y: m.y, yr: 1.2 }
      : m.fails < 4 ? { x: m.x, z: m.z, r: 3, y: m.y, yr: 3 } : { x: m.x, z: m.z, r: 2.5 };
    return { goal, opts: { maxNodes: GOTO_NODES, swim: m.fails > 0, safe: m.safe }, final: true };
  }
  _gotoResult(m, s, plan, route, ahead) {
    const progress = s.best >= 0 ? s.h[0] - s.h[s.best] : 0;
    if (s.status === 'found' || progress > 3) {
      m.final = plan.final && s.status === 'found';
      m.safe = false;
      if (!this.mover.active) this.mover.run = true;
      if (route.length) return this.mover.extend(route);
      if (m.final) return this._finish('ok');
    }
    if (ahead) { m.waitForTail = true; return; } // try again from there, with more terrain loaded
    if (++m.fails >= 6) return this._finish('no-route');
    this.holdUntil = performance.now() + 350;
  }

  /* -------------------------------- events ------------------------------- */
  _ended(why) {
    const m = this.mode;
    if (!m) return;
    if (this.job) { this.job.cancelled = true; this.job = null; }
    if (why === 'blocked') {
      // Drifted behind a corner: a fresh route from here solves it. Twice in
      // the same place means the planner does not see what is in the way.
      const p = this.bot.entity.position, b = this.blockedAt;
      if (b && Math.hypot(p.x - b.x, p.z - b.z) < 0.7) why = 'stuck';
      this.blockedAt = { x: p.x, z: p.z };
    }
    if (m.type === 'roam') {
      m.stuck = why === 'stuck' ? m.stuck + 1 : 0;
      if (m.stuck >= 2) { this.mover.nudge(); m.stuck = 1; }
    } else {
      m.waitForTail = false;
      if (why === 'arrived') { if (m.final) return this._finish('ok'); }
      else {
        m.final = false;
        if (why === 'stuck') { if (++m.fails >= 6) return this._finish('no-route'); if (m.fails > 1) this.mover.nudge(); }
      }
    }
    this._feed();
  }
}

module.exports = { Pilot };
