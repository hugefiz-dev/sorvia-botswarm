'use strict';

/*
 * pathfind.js — finds a walkable route through the terrain.
 *
 * A* over standing positions. A node is a cell (x, c, z) a bot can have its feet
 * in; its exact floor height follows from the blocks (slabs, paths, snow…).
 * A search is resumable: it works in slices of a few milliseconds, so a long
 * one never holds up the other bots on the same thread.
 *
 * The raw route is then pulled tight like a string, which turns the staircase
 * pattern of a grid search into the few straight lines a player would walk.
 */

const { performance } = require('perf_hooks');
const { PASS, SOLID, WATER, DANGER, CLIMB } = require('./world');

const LAND = 0, SWIM = 1, LADDER = 2;
const NONE = -1;
const STEP = 0.6;          // walked up without jumping
const JUMP = 1.25;         // reachable with a jump
const MAX_DROP = 3.3;      // falls that do no damage
const TALL = 1.8;          // player height
// Half the player's width, a hair under the real 0.3: a body leaning against a
// wall touches it with exactly zero distance and must not count as inside it.
const HALF = 0.299;

const enc = (h, kind) => kind * 10000 + h + 1000;
const heightOf = (v) => (v % 10000) - 1000;
const kindOf = (v) => (v / 10000) | 0;

const DX = [1, -1, 0, 0], DZ = [0, 0, 1, -1];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];

/* ------------------------------ body geometry ----------------------------- */
// Is the column (x, z) free of collisions between the heights y0 and y1?
function clear(w, x, z, y0, y1) {
  for (let y = Math.floor(y0 + 1e-6) - 1; y < y1 - 1e-6; y++) {
    const s = w.at(x, y, z);
    if (s === null) return false;
    if (s.kind === PASS || s.kind === CLIMB) continue;
    if (s.kind === SOLID) { if (y + s.top > y0 + 1e-6 && y + s.bottom < y1 - 1e-6) return false; }
    else if (y + 1 > y0 + 1e-6) return false; // water, lava, fire…
  }
  return true;
}

// Where a body centred on (x, z) that is currently at height h would stand:
// the highest floor under its footprint, or NaN when it cannot be there.
function footing(w, x, z, h) {
  const x0 = Math.floor(x - HALF), x1 = Math.floor(x + HALF), z0 = Math.floor(z - HALF), z1 = Math.floor(z + HALF);
  let best = -Infinity;
  for (let cx = x0; cx <= x1; cx++) {
    for (let cz = z0; cz <= z1; cz++) {
      const low = Math.floor(h) - 4;
      for (let y = Math.floor(h + JUMP); y >= low; y--) {
        const s = w.at(cx, y, cz);
        if (s === null || s.kind === DANGER || s.kind === WATER) return NaN;
        if (s.kind !== SOLID) continue;
        const t = y + s.top;
        if (t > h + JUMP + 1e-6) return NaN;
        if (t > best) best = t;
        break;
      }
    }
  }
  if (best < h - MAX_DROP) return NaN;
  for (let cx = x0; cx <= x1; cx++) {
    for (let cz = z0; cz <= z1; cz++) if (!clear(w, cx, cz, best, best + TALL)) return NaN;
  }
  return best;
}

// Can a body walk from a to b in a straight line (jumping up single blocks and
// dropping off small ledges on the way)?
function straight(w, ax, az, ah, bx, bz, bh) {
  const dx = bx - ax, dz = bz - az, len = Math.hypot(dx, dz);
  if (len < 0.05) return Math.abs(ah - bh) < STEP;
  const n = Math.ceil(len / 0.25);
  let h = ah, lastRise = -9;
  for (let i = 1; i <= n; i++) {
    const d = len * i / n, x = ax + dx * i / n, z = az + dz * i / n;
    const f = footing(w, x, z, h);
    if (f !== f) return false;
    if (f - h > STEP) {
      if (d - lastRise < 0.8) return false; // no room to land between two jumps
      lastRise = d;
      const px = ax + dx * (i - 1) / n, pz = az + dz * (i - 1) / n;
      if (!roomToJump(w, px, pz, h, f - h)) return false;
    }
    h = f;
  }
  return Math.abs(h - bh) <= STEP;
}
function roomToJump(w, x, z, h, rise) {
  for (let cx = Math.floor(x - HALF); cx <= Math.floor(x + HALF); cx++) {
    for (let cz = Math.floor(z - HALF); cz <= Math.floor(z + HALF); cz++) if (!clear(w, cx, cz, h + STEP, h + rise + TALL)) return false;
  }
  return true;
}

/* --------------------------------- search --------------------------------- */
class Search {
  /*
   * goal: { x, z, r, y?, yr? } — without y any height counts as arrived.
   * opts: { maxNodes, swim, safe } — swim allows entering water, safe rules out
   * drops that cannot be climbed back up.
   */
  constructor(world, start, goal, opts) {
    this.w = world;
    this.goal = goal;
    this.maxNodes = (opts && opts.maxNodes) || 3000;
    this.swim = !!(opts && opts.swim);
    this.maxDrop = opts && opts.safe ? JUMP : MAX_DROP;
    this.ox = start.x - 512; this.oy = start.y - 256; this.oz = start.z - 512;
    this.memo = new Map();
    this.index = new Map();  // cell key -> node number
    this.nx = []; this.nc = []; this.nz = []; this.nv = [];
    this.g = []; this.h = []; this.parent = []; this.jumped = []; this.closed = [];
    this.heap = [];          // node numbers ordered by f
    this.f = [];
    this.expanded = 0;
    this.best = -1;
    this.done = false;
    this.status = 'none';
    const v = this.stand(start.x, start.y, start.z);
    if (v === NONE) { this.done = true; return; }
    this.swim = this.swim || kindOf(v) === SWIM; // already wet: getting out must be possible
    this.offer(start.x, start.y, start.z, v, 0, -1, false);
    this.best = 0;
  }

  key(x, c, z) {
    const a = x - this.ox, b = c - this.oy, d = z - this.oz;
    if (a < 0 || a > 1023 || b < 0 || b > 511 || d < 0 || d > 1023) return -1;
    return (a * 1024 + d) * 512 + b;
  }

  stand(x, c, z) {
    const k = this.key(x, c, z);
    if (k < 0) return NONE;
    let v = this.memo.get(k);
    if (v === undefined) { v = this._stand(x, c, z); this.memo.set(k, v); }
    return v;
  }
  _stand(x, c, z) {
    const w = this.w, s = w.at(x, c, z);
    if (s === null || s.kind === DANGER) return NONE;
    if (s.kind === WATER) {
      const up = w.at(x, c + 1, z);
      return up !== null && (up.kind === PASS || up.kind === WATER) ? enc(c, SWIM) : NONE;
    }
    if (s.kind === CLIMB) return clear(w, x, z, c, c + TALL) ? enc(c, LADDER) : NONE;
    let h = c, kind = LAND;
    if (s.kind === SOLID) {
      if (s.top > 0.96) return NONE;
      h = c + s.top;
    } else {
      const b = w.at(x, c - 1, z);
      if (b === null) return NONE;
      if (b.kind === CLIMB) kind = LADDER; // standing at the top of a ladder
      else if (b.kind !== SOLID || b.top < 0.99 || b.top > 1.001) return NONE;
    }
    return clear(w, x, z, h, h + TALL) ? enc(h, kind) : NONE;
  }

  heuristic(x, z, h) {
    const g = this.goal, dx = Math.abs(x + 0.5 - g.x), dz = Math.abs(z + 0.5 - g.z);
    let d = Math.max(dx, dz) + 0.414 * Math.min(dx, dz);
    if (g.y !== undefined) d += Math.abs(h - g.y) * 0.6;
    return d * 1.05;
  }
  reached(i) {
    const g = this.goal, dx = this.nx[i] + 0.5 - g.x, dz = this.nz[i] + 0.5 - g.z;
    if (dx * dx + dz * dz > g.r * g.r) return false;
    return g.y === undefined || Math.abs(heightOf(this.nv[i]) - g.y) <= (g.yr || 1);
  }

  offer(x, c, z, v, cost, parent, jumped) {
    const k = this.key(x, c, z);
    if (k < 0) return;
    let i = this.index.get(k);
    if (i === undefined) {
      i = this.nx.length;
      this.index.set(k, i);
      this.nx.push(x); this.nc.push(c); this.nz.push(z); this.nv.push(v);
      const h = this.heuristic(x, z, heightOf(v));
      this.g.push(cost); this.h.push(h); this.f.push(cost + h);
      this.parent.push(parent); this.jumped.push(jumped); this.closed.push(false);
      if (this.best >= 0 && h < this.h[this.best]) this.best = i;
    } else {
      if (this.closed[i] || this.g[i] <= cost) return;
      this.g[i] = cost; this.f[i] = cost + this.h[i]; this.parent[i] = parent; this.jumped[i] = jumped;
    }
    this._push(i); // a stale duplicate deeper in the heap is skipped when popped
  }
  _push(i) {
    const q = this.heap, f = this.f; let n = q.length; q.push(i);
    while (n > 0) { const p = (n - 1) >> 1; if (f[q[p]] <= f[i]) break; q[n] = q[p]; n = p; }
    q[n] = i;
  }
  _pop() {
    const q = this.heap, f = this.f, top = q[0], last = q.pop();
    if (q.length) {
      let n = 0; const len = q.length;
      for (;;) {
        let c = 2 * n + 1; if (c >= len) break;
        if (c + 1 < len && f[q[c + 1]] < f[q[c]]) c++;
        if (f[q[c]] >= f[last]) break;
        q[n] = q[c]; n = c;
      }
      q[n] = last;
    }
    return top;
  }

  // Works until the deadline; returns true once there is a result.
  run(deadline) {
    while (!this.done) {
      for (let k = 0; k < 24; k++) {
        if (!this.heap.length) return this._finish('partial');
        const i = this._pop();
        if (this.closed[i]) continue;
        this.closed[i] = true;
        if (this.reached(i)) { this.best = i; return this._finish('found'); }
        if (++this.expanded > this.maxNodes) return this._finish('partial');
        this._expand(i);
      }
      if (performance.now() >= deadline) return false;
    }
    return true;
  }
  _finish(status) { this.done = true; this.status = this.best <= 0 && status !== 'found' ? 'none' : status; return true; }

  _expand(i) {
    const x = this.nx[i], c = this.nc[i], z = this.nz[i], v = this.nv[i], g = this.g[i];
    const h = heightOf(v), kind = kindOf(v), w = this.w;
    for (let d = 0; d < 4; d++) {
      const nx = x + DX[d], nz = z + DZ[d];
      let found = false;
      for (let nc = c + 1; nc >= c - 3; nc--) {
        const nv = this.stand(nx, nc, nz);
        if (nv === NONE) {
          if (nc > c) continue;
          const s = w.at(nx, nc, nz);
          if (s === null || (s.kind !== PASS && s.kind !== CLIMB)) { found = s !== null && s.kind === SOLID && nc === c; break; }
          continue;
        }
        const nh = heightOf(nv), nk = kindOf(nv), rise = nh - h;
        found = rise > -JUMP; // a hole too deep to climb out of is worth jumping over
        if (nk === SWIM && kind !== SWIM && !this.swim) break;
        let cost;
        if (rise > STEP) {
          if (rise > (kind === SWIM ? 1.05 : JUMP) || !clear(w, x, z, kind === SWIM ? h + 1 : h + STEP, nh + TALL)) break;
          cost = 1.5;
        } else if (rise >= -STEP) {
          if (rise < 0 && nk !== SWIM && !clear(w, nx, nz, h, h + TALL)) break;
          cost = 1;
        } else {
          if (rise < -this.maxDrop || (nk !== SWIM && !clear(w, nx, nz, nh, h + TALL))) break;
          cost = 1 - rise * 0.3;
        }
        if (nk === SWIM) cost += kind === SWIM ? 1.2 : 8;
        this.offer(nx, nc, nz, nv, g + cost, i, false);
        break;
      }
      if (!found && kind === LAND) this._leap(i, d, x, c, z, h, g);
    }
    if (kind !== LADDER) {
      for (const [dx, dz] of DIAG) {
        for (let nc = c + 1; nc >= c - 1; nc--) {
          const nv = this.stand(x + dx, nc, z + dz);
          if (nv === NONE) continue;
          const nh = heightOf(nv), nk = kindOf(nv), rise = nh - h;
          if (nk !== kind || rise > STEP || rise < -1.01) break;
          if (kind === SWIM) {
            if (nc === c && this.stand(x + dx, c, z) !== NONE && this.stand(x, c, z + dz) !== NONE) this.offer(x + dx, nc, z + dz, nv, g + 3.1, i, false);
            break;
          }
          const y0 = Math.max(h, nh), y1 = y0 + TALL;
          if (clear(w, x + dx, z, y0, y1) && clear(w, x, z + dz, y0, y1) && (rise >= 0 || clear(w, x + dx, z + dz, nh, h + TALL))) {
            this.offer(x + dx, nc, z + dz, nv, g + 1.414 - Math.min(0, rise) * 0.3, i, false);
          }
          break;
        }
      }
    }
    if (kind !== LAND) {
      for (const nc of [c + 1, c - 1]) {
        const nv = this.stand(x, nc, z);
        if (nv === NONE) continue;
        const nk = kindOf(nv);
        if (kind === SWIM ? nk === SWIM && nc > c : nk !== SWIM) this.offer(x, nc, z, nv, g + 1.6, i, false);
      }
    }
  }

  // A running jump over a gap of one or two blocks.
  _leap(i, d, x, c, z, h, g) {
    const w = this.w, dx = DX[d], dz = DZ[d];
    if (!clear(w, x, z, h, h + 3)) return;
    for (let dist = 2; dist <= 3; dist++) {
      const mx = x + dx * (dist - 1), mz = z + dz * (dist - 1);
      if (!clear(w, mx, mz, h, h + 3)) return;
      for (let y = Math.floor(h) - 1; y >= Math.floor(h) - 4; y--) { const s = w.at(mx, y, mz); if (s === null || s.kind === DANGER) return; if (s.kind !== PASS) break; }
      const lx = x + dx * dist, lz = z + dz * dist;
      for (let nc = dist === 2 ? c + 1 : c; nc >= c - 2; nc--) {
        const nv = this.stand(lx, nc, lz);
        if (nv === NONE) continue;
        const nh = heightOf(nv);
        if (kindOf(nv) !== LAND || nh - h > (dist === 2 ? 1.01 : 0.1) || nh - h < -2.1 || !clear(w, lx, lz, nh, Math.max(h, nh) + 2.6)) break;
        this.offer(lx, nc, lz, nv, g + dist + 2.5, i, true);
        return;
      }
    }
  }

  // Would following this route end in a hole with no way back out? Only a drop
  // too high to climb can cause that, so anything else is answered at once.
  trapped() {
    let drop = false;
    for (let i = this.best; i > 0 && !drop; i = this.parent[i]) drop = heightOf(this.nv[this.parent[i]]) - heightOf(this.nv[i]) > JUMP;
    if (!drop) return false;
    const b = this.best;
    const back = new Search(this.w, { x: this.nx[b], y: this.nc[b], z: this.nz[b] }, { x: this.nx[0] + 0.5, z: this.nz[0] + 0.5, r: 0.6 }, { maxNodes: 250, swim: this.swim });
    back.run(Infinity);
    return back.status !== 'found' && back.expanded <= 250;
  }

  // Straightened waypoints from `from` (exact position) to the best node:
  // [{ x, z, h, kind, leap }]. `cell` of the last one seeds the next search.
  path(from) {
    if (this.best < 0) return [];
    const chain = [];
    for (let i = this.best; i >= 0; i = this.parent[i]) chain.push(i);
    chain.reverse();
    const pts = chain.map((i) => ({
      x: this.nx[i] + 0.5, z: this.nz[i] + 0.5, h: heightOf(this.nv[i]), kind: kindOf(this.nv[i]), leap: this.jumped[i],
      cell: { x: this.nx[i], y: this.nc[i], z: this.nz[i] }
    }));
    const out = [];
    let ax = from.x, az = from.z, ah = from.h !== undefined ? from.h : pts[0].h, i = 0;
    if (pts[0].kind !== LAND) { out.push(pts[0]); ax = pts[0].x; az = pts[0].z; ah = pts[0].h; }
    while (i < pts.length - 1) {
      let j = i + 1;
      if (plain(pts[j])) {
        // Reach as far ahead as a straight walk allows. The stride widens with
        // distance to keep this cheap; a miss is retried a little closer in.
        let far = i, end = j;
        while (end < pts.length && plain(pts[end]) && end - i <= 40) end++;
        for (let k = j; k < end; k = k === end - 1 ? end : Math.min(end - 1, k + Math.max(1, (k - i) >> 2))) {
          let hit = -1;
          for (let q = k; q > far && q > k - 3; q--) if (straight(this.w, ax, az, ah, pts[q].x, pts[q].z, pts[q].h)) { hit = q; break; }
          if (hit < 0) break;
          far = hit;
          if (hit !== k) break;
        }
        if (far > i) j = far;
        else if (i === 0 && (Math.abs(ax - pts[0].x) > 0.05 || Math.abs(az - pts[0].z) > 0.05)) {
          // Standing off-centre with something in the way: centre up first.
          out.push(pts[0]); ax = pts[0].x; az = pts[0].z; ah = pts[0].h;
          continue;
        }
      }
      const p = pts[j];
      out.push(p); ax = p.x; az = p.z; ah = p.h; i = j;
    }
    if (!out.length && pts.length) out.push(pts[0]);
    return out;
  }
}
const plain = (p) => p.kind === LAND && !p.leap;

// The cell a bot standing at `pos` occupies, or the nearest one it could be in.
function cellAt(world, pos) {
  const x = Math.floor(pos.x), y = Math.floor(pos.y + 0.01), z = Math.floor(pos.z);
  const probe = new Search(world, { x, y, z }, { x, z, r: 0 }, { maxNodes: 1 });
  let best = null, bd = Infinity;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dy = 1; dy >= -2; dy--) {
        const v = probe.stand(x + dx, y + dy, z + dz);
        if (v === NONE) continue;
        const d = Math.hypot(x + dx + 0.5 - pos.x, z + dz + 0.5 - pos.z) + Math.abs(heightOf(v) - pos.y) * 1.5;
        if (d < bd) { bd = d; best = { x: x + dx, y: y + dy, z: z + dz }; }
      }
    }
  }
  return best;
}

/* --------------------------------- planner -------------------------------- */
// Runs everybody's searches a slice at a time. Bots that are standing still go
// first; bots that are only planning ahead can wait, nobody sees them do it.
class Planner {
  constructor() { this.urgent = []; this.ahead = []; this.current = null; }
  request(search, urgent, cb) {
    const job = { search, cb, cancelled: false };
    if (search.done) { setImmediate(() => { if (!job.cancelled) cb(search); }); return job; }
    (urgent ? this.urgent : this.ahead).push(job);
    return job;
  }
  get backlog() { return this.urgent.length + this.ahead.length + (this.current ? 1 : 0); }
  work(budgetMs) {
    const deadline = performance.now() + budgetMs;
    for (;;) {
      if (!this.current) this.current = this.urgent.shift() || this.ahead.shift() || null;
      const job = this.current;
      if (!job) return;
      if (job.cancelled) { this.current = null; continue; }
      if (job.search.run(deadline)) { this.current = null; job.cb(job.search); }
      if (performance.now() >= deadline) return;
    }
  }
}

module.exports = { Search, Planner, cellAt, footing, straight, roomToJump, clear, LAND, SWIM, LADDER, STEP, JUMP, HALF };
