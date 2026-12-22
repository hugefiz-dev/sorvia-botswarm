'use strict';

/*
 * ticker.js — one clock for every bot on this thread.
 *
 * setInterval(50) does not mean "every 50 ms": Windows rounds timers up to its
 * 15.6 ms system tick, so it fires every 62 ms and a naive loop then has to run
 * two ticks back to back to catch up. Other players see that as a stutter.
 * Here each bot has its own ideal schedule, 50 ms apart, and is ticked at the
 * wake-up closest to it: never two ticks at once, never any drift.
 *
 * The server samples every player once per 50 ms tick of its own. A bot whose
 * packets arrive right around that moment lands on either side of it at random,
 * which looks like standing still for one tick and moving double in the next.
 * The arrival times of the server's packets give its rhythm away, so the ticker
 * slowly shifts all bots to where their packets land as far as possible from
 * the moment the server samples them.
 */

const { performance } = require('perf_hooks');

const TICK_MS = 50;
const SPREAD_MS = 2;     // bots are staggered over this much of the tick
// Where to arrive, counted from the end of the server's tick, as long as nothing
// is known about how busy it is.
const AFTER_BEAT_MS = 5;
const BUCKETS = 10;      // resolution of the idle-time profile: 5 ms each
const MAX_LAG_MS = 250; // further behind than this, skip ahead instead of racing

class Ticker {
  constructor() {
    this.items = new Set();
    this.timer = null;
    this.idle = null;       // called with the time budget left after each round
    this.quantum = 8;       // measured distance between wake-ups
    this.last = 0;
    this.phase = 0;
    this.late = 0;          // worst lateness since the last read (diagnostics)
    this.sx = 0; this.sy = 0;   // running circular mean of tick-end arrivals
    this.trips = [];            // latest round trips to the server, ms
    this.quick = new Array(BUCKETS).fill(-1); // see echo()
    this.echoes = 0;
    this._loop = this._loop.bind(this);
  }

  add(fn) {
    // The golden ratio spreads any number of bots evenly over the tick.
    this.phase = (this.phase + 0.618033988749895) % 1;
    const item = { fn, due: performance.now() + this.phase * TICK_MS, offset: (this.phase - 0.5) * SPREAD_MS };
    this.items.add(item);
    if (!this.timer) { this.last = performance.now(); this.timer = setTimeout(this._loop, 4); }
    return item;
  }
  // Something the server sends at the end of its tick just came in.
  heard(now) {
    const a = (now % TICK_MS) / TICK_MS * 2 * Math.PI;
    this.sx = this.sx * 0.995 + Math.cos(a);
    this.sy = this.sy * 0.995 + Math.sin(a);
  }
  // The shortest of the last few round trips: the others include waiting for
  // somebody's CPU, which says nothing about the distance to the server.
  get rtt() { return this.trips.length ? Math.min(...this.trips) : 0; }
  trip(ms) { this.trips.push(ms); if (this.trips.length > 8) this.trips.shift(); }
  /*
   * A request that only the server's main thread can answer was sent and
   * answered at these times. An instant answer means the server was idle, a late
   * one that it was in the middle of a tick. Sorted by when in the cycle they
   * were sent, the answers show how long the server rests after each tick.
   */
  echo(sentAt, answeredAt) {
    const beat = this._beat();
    if (beat !== beat) return;
    let at = (sentAt + this.rtt - beat) % TICK_MS;
    if (at < 0) at += TICK_MS;
    const b = Math.floor(at / TICK_MS * BUCKETS), quick = answeredAt - sentAt - this.rtt < 7 ? 1 : 0;
    this.quick[b] = this.quick[b] < 0 ? quick : this.quick[b] + (quick - this.quick[b]) * 0.2;
    this.echoes++;
  }
  // How long the server rests between two ticks, or NaN when not known (yet).
  get rest() {
    if (this.echoes < 30) return NaN;
    let n = 0;
    // The end of a tick wobbles, so the very first bucket says little.
    for (let b = 1; b < BUCKETS && (this.quick[b] < 0 || this.quick[b] > 0.5); b++) n = b;
    return n ? (n + 1) * TICK_MS / BUCKETS : 0;
  }
  // When in the 50 ms cycle to send, or NaN while the rhythm is unclear.
  _target() {
    // Half a tick before the next one starts is as far away from either as it gets.
    const rest = this.rest;
    return this._beat() + (rest === rest ? rest - TICK_MS / 2 : AFTER_BEAT_MS) - this.rtt;
  }
  _beat() {
    if (Math.hypot(this.sx, this.sy) < 20) return NaN; // out of at most 200: no clear beat (yet)
    return Math.atan2(this.sy, this.sx) / (2 * Math.PI) * TICK_MS;
  }

  remove(item) { this.items.delete(item); }
  stop() { this.items.clear(); if (this.timer) clearTimeout(this.timer); this.timer = null; }

  _loop() {
    const now = performance.now();
    const gap = now - this.last; this.last = now;
    if (gap < 40) this.quantum += (gap - this.quantum) * 0.05;
    const target = this._target();
    const horizon = now + Math.min(8, this.quantum / 2);
    for (const it of this.items) {
      if (it.due > horizon) continue;
      const lag = now - it.due;
      if (lag > this.late) this.late = lag;
      if (lag > MAX_LAG_MS) it.due = now;
      it.due += TICK_MS;
      if (target === target) { // drift towards the target, at most 1 ms per tick
        let e = (target + it.offset - it.due) % TICK_MS;
        if (e > TICK_MS / 2) e -= TICK_MS; else if (e < -TICK_MS / 2) e += TICK_MS;
        it.due += Math.max(-1, Math.min(1, e * 0.2));
      }
      it.fn(now);
    }
    if (this.idle) this.idle();
    this.timer = this.items.size || this.idle ? setTimeout(this._loop, 4) : null;
  }
}

module.exports = { Ticker, TICK_MS };
