'use strict';

/*
 * mover.js — walks a route the way a player would.
 *
 * Every tick it aims at a point a little further along the route, turns the
 * head towards it gradually and keeps the forward key down. Corners come out as
 * curves, single blocks are jumped just before they are hit, and because the
 * next stretch is already planned while the current one is being walked, the
 * bot never has to stop and think.
 */

const { footing, straight, roomToJump, LAND, SWIM, LADDER, STEP } = require('./pathfind');

const LOOK_AHEAD = 1.7;       // how far down the route to aim
const ARRIVE = 0.4;
const STUCK_TICKS = 16;       // no progress for this long: give up on this route
const BLOCKED_TICKS = 4;      // same, when it is obvious that something is in the way
const WALL_YAW = { north: Math.PI, south: 0, west: -Math.PI / 2, east: Math.PI / 2 };

class Mover {
  constructor(bot) {
    this.bot = bot;
    this.w = bot.terrain;
    this.route = [];
    this.i = 0;
    this.from = null;         // where the current stretch started
    this.run = true;
    this.onEnd = null;        // (reason) => void; 'arrived' | 'stuck' | 'blocked' | 'off-route' | 'moved'
    this.onTick = null;       // called while walking, to plan ahead
    this.best = Infinity; this.still = 0;
    this.pressing = false;
    this.nudging = 0; this.nudgeYaw = 0;
    bot.mover = this;
    bot.on('forcedMove', () => { if (this.active) this.end('moved'); });
  }

  get active() { return this.i < this.route.length; }
  get tail() { return this.active ? this.route[this.route.length - 1] : null; }
  // Blocks left to walk, capped: only used to decide when to plan ahead.
  remaining() {
    if (!this.active) return 0;
    const p = this.bot.entity.position;
    let x = p.x, z = p.z, d = 0;
    for (let k = this.i; k < this.route.length && d < 64; k++) { const r = this.route[k]; d += Math.hypot(r.x - x, r.z - z); x = r.x; z = r.z; }
    return d;
  }

  follow(route) {
    this.route = route; this.i = 0;
    this._newStretch();
  }
  // Continue seamlessly into another route that starts where this one ends.
  extend(route) {
    if (!this.active) return this.follow(route);
    this.route = this.route.slice(this.i).concat(route);
    this.i = 0;
  }
  clear() { this.route = []; this.i = 0; this.nudging = 0; }
  // Shake loose from whatever corner the planner could not see.
  nudge() { this.nudging = 12; this.nudgeYaw = Math.random() * Math.PI * 2; }
  end(reason) { this.clear(); const cb = this.onEnd; if (cb) cb(reason); }

  _newStretch() {
    const p = this.bot.entity && this.bot.entity.position;
    this.from = p ? { x: p.x, y: p.y, z: p.z } : null;
    this.best = Infinity; this.still = 0;
  }
  release() {
    if (!this.pressing) return;
    this.pressing = false;
    const b = this.bot;
    b.setControlState('forward', false); b.setControlState('jump', false); b.setControlState('sprint', false);
  }

  tick(ent) {
    if (this.nudging > 0) {
      this.nudging--;
      this.pressing = true;
      this.bot.steer(ent, this.nudgeYaw, 0);
      this.bot.setControlState('forward', true);
      this.bot.setControlState('jump', this.nudging > 4);
      return;
    }
    if (this.onTick) this.onTick();
    if (!this.active) { this.release(); return; }
    const b = this.bot, p = ent.position, w = this.w;
    this.pressing = true;

    let t = this.route[this.i];
    let dx = t.x - p.x, dz = t.z - p.z, dist = Math.hypot(dx, dz);
    // Reached this waypoint, or walked past it?
    while (this._passed(t, p, dist, ent)) {
      this.i++;
      if (!this.active) { this.end('arrived'); if (!this.active) { this.release(); return; } }
      else this._newStretch();
      t = this.route[this.i];
      dx = t.x - p.x; dz = t.z - p.z; dist = Math.hypot(dx, dz);
    }
    const next = this.route[this.i + 1];

    /* progress watch */
    const left = dist + Math.abs(t.h - p.y) * 0.5;
    if (left < this.best - 0.15) { this.best = left; this.still = 0; }
    else if (++this.still > STUCK_TICKS + (t.kind === LAND ? 0 : 30)) return this.end('stuck');
    if (ent.onGround && t.kind === LAND && !t.leap) {
      if (this.still > BLOCKED_TICKS && ent.isCollidedHorizontally && !straight(w, p.x, p.z, p.y, t.x, t.z, t.h)) return this.end('blocked');
      if (this.from) {
        // Swung wide: fine as long as the way from here is clear too.
        const sx = t.x - this.from.x, sz = t.z - this.from.z, sl = Math.hypot(sx, sz);
        if (sl > 0.5 && Math.abs((p.x - this.from.x) * sz - (p.z - this.from.z) * sx) / sl > 0.9) {
          if (!straight(w, p.x, p.z, p.y, t.x, t.z, t.h)) return this.end('off-route');
          this.from = { x: p.x, y: p.y, z: p.z };
        }
      }
    }
    if (ent.onGround && this.from && p.y < Math.min(this.from.y, t.h) - 2) return this.end('off-route'); // fell off

    if (t.kind === LADDER || (ent.isInWater && t.kind === SWIM)) return this._special(ent, t, dx, dz, dist);

    /* aim: cut the corner into the next stretch when the way is clear */
    let ax = t.x, az = t.z;
    if (next && next.kind === LAND && !next.leap && !t.leap && dist < LOOK_AHEAD) {
      const nx = next.x - t.x, nz = next.z - t.z, nl = Math.hypot(nx, nz);
      if (nl > 0.1) {
        const k = Math.min(LOOK_AHEAD - dist, nl) / nl;
        const cx = t.x + nx * k, cz = t.z + nz * k;
        if (ent.onGround) {
          const f = footing(w, cx, cz, t.h);
          this.cut = f === f && straight(w, p.x, p.z, p.y, cx, cz, f);
        }
        if (this.cut) { ax = cx; az = cz; }
      }
    } else this.cut = false;

    const yaw = Math.atan2(-(ax - p.x), -(az - p.z));
    const off = dist < 0.15 && !next ? 0 : b.steer(ent, yaw, this._pitch(t, p, dist));
    const fx = -Math.sin(ent.yaw), fz = -Math.cos(ent.yaw);

    /* legs */
    let forward = true;
    if (off > 0.9) {
      // A sharp turn: keep walking through it if the arc is safe ground.
      const f = ent.onGround ? footing(w, p.x + fx * 0.6, p.z + fz * 0.6, p.y) : p.y;
      forward = off < 2.2 && f === f && Math.abs(f - p.y) <= STEP;
    }
    const wet = ent.isInWater || ent.isInLava;
    const canRun = !wet && off < 0.6 && (b.food === undefined || b.food > 6);
    const sprint = forward && canRun && (this.run || t.leap);
    let jump = wet;
    if (!wet && ent.onGround && forward) jump = this._mustJump(ent, t, fx, fz, sprint);
    b.setControlState('forward', forward);
    b.setControlState('sprint', sprint);
    b.setControlState('jump', jump);
  }

  _passed(t, p, dist, ent) {
    if (Math.abs(p.y - t.h) > 1.3) return false;
    if (t.kind === LADDER) return dist < 0.35 && Math.abs(p.y - t.h) < 0.35;
    if (t.leap && !ent.onGround) return false;
    const last = this.i === this.route.length - 1;
    if (dist < (last ? ARRIVE : 0.45)) return true;
    if (this.cut && dist < 0.9 && ent.onGround) return true;
    if (!this.from || dist > 1.2) return false;
    const sx = t.x - this.from.x, sz = t.z - this.from.z; // crossed the finish line
    return (sx || sz) && (p.x - t.x) * sx + (p.z - t.z) * sz > 0;
  }

  // Eyes mostly level, dipping a little on the way down and up on a climb.
  _pitch(t, p, dist) {
    return Math.max(-0.35, Math.min(0.25, Math.atan2(t.h - p.y, Math.max(6, dist)) * 0.8 - 0.04));
  }

  // Jump exactly when a block is about to be in the way, or at the edge of a gap.
  _mustJump(ent, t, fx, fz, sprint) {
    const w = this.w, p = ent.position, v = ent.velocity;
    const speed = Math.max(Math.hypot(v.x, v.z), sprint ? 0.2 : 0.13);
    if (t.leap) {
      const d = speed + 0.12, f = footing(w, p.x + fx * d, p.z + fz * d, p.y);
      return !(f === f) || f < p.y - STEP || f > p.y + STEP;
    }
    const reach = Math.min(speed * 3.1 + 0.1, 1);
    for (let d = 0.2; d <= reach; d += 0.2) {
      const f = footing(w, p.x + fx * d, p.z + fz * d, p.y);
      if (f !== f) return this.still > 6 && ent.isCollidedHorizontally; // clipped a corner: hop
      if (f > p.y + STEP) return roomToJump(w, p.x, p.z, p.y, f - p.y);
      if (f < p.y - STEP) return false;
    }
    return false;
  }

  _special(ent, t, dx, dz, dist) {
    const b = this.bot;
    b.setControlState('sprint', false);
    if (t.kind === LADDER) {
      const s = this.w.at(Math.floor(t.x), Math.floor(t.h), Math.floor(t.z));
      const up = t.h > ent.position.y + 0.1;
      const wall = s && s.properties && WALL_YAW[s.properties.facing];
      const centred = dist < 0.3;
      if (centred && up && wall !== undefined) b.steer(ent, wall, 0.3);
      else if (dist > 0.05) b.steer(ent, Math.atan2(-dx, -dz), 0);
      b.setControlState('forward', !centred || (up && wall !== undefined));
      b.setControlState('jump', up && centred);
      return;
    }
    const off = b.steer(ent, Math.atan2(-dx, -dz), 0);
    b.setControlState('forward', off < 1.2);
    b.setControlState('jump', true); // keep the head above water
  }
}

module.exports = { Mover };
