'use strict';

/*
 * body.js — the physical side of a bot: gravity, collisions, controls, looking
 * around, and telling the server where it is.
 *
 * Replaces mineflayer's own physics plugin (same bot API, protocol handling
 * follows mineflayer's MIT-licensed lib/plugins/physics.js). The differences:
 *   - driven by the shared drift-free Ticker instead of one setInterval per bot;
 *   - terrain lookups go through BotWorld instead of building Block objects;
 *   - the head turns gradually and the body walks where the head points, like a
 *     player with a mouse, instead of walking one way while looking another;
 *   - a bot that stands still costs next to nothing;
 *   - the server's own "sprinting" speed modifier is not applied a second time,
 *     which made bots run 30 % too fast on 1.21+.
 */

const { performance } = require('perf_hooks');
const { Physics, PlayerState } = require('prismarine-physics');
const { BotWorld } = require('./world');

const PI = Math.PI, PI_2 = Math.PI * 2;
const mod = (a, n) => ((a % n) + n) % n;
const toNotchYaw = (y) => (PI - y) * 180 / PI;
const toNotchPitch = (p) => -p * 180 / PI;
const fromNotchYaw = (y) => mod(PI - y * PI / 180, PI_2);
const fromNotchPitch = (p) => mod(-p * PI / 180 + PI, PI_2) - PI;
const angleDelta = (to, from) => { let d = (to - from) % PI_2; if (d < -PI) d += PI_2; else if (d > PI) d -= PI_2; return d; };

const TURN_EASE = 0.38;                 // share of the remaining angle turned per tick
const TURN_MIN = 1.5 * PI / 180;
const TURN_MAX = 24 * PI / 180;
function turnToward(from, to) {
  const d = angleDelta(to, from), a = Math.abs(d);
  if (a < 0.002) return to;
  return from + Math.sign(d) * Math.min(a, Math.max(TURN_MIN, Math.min(TURN_MAX, a * TURN_EASE)));
}

const SPRINT_IDS = new Set(['minecraft:sprinting', 'sprinting', '662a6b8d-da3e-4c1c-8813-96ea6097278d']);
const engines = new Map(); // physics constants per version, shared by all bots

// A body pushed against a wall ends up at, say, 2.3 — and 2.3 - 0.3 is
// 1.9999999999999998, which prismarine-physics takes for "already inside the
// block" and lets it walk through. The server then drags it back. So keep a
// touching body a hair clear of the surface (block shapes sit on a 1/16 grid).
const HALF_WIDTH = 0.3, CLEARANCE = 1e-7;
function clearOfWalls(v) {
  const lo = v - HALF_WIDTH, a = Math.round(lo * 16) / 16;
  if (lo < a && a - lo < CLEARANCE) return a + HALF_WIDTH + CLEARANCE;
  const hi = v + HALF_WIDTH, b = Math.round(hi * 16) / 16;
  if (hi > b && hi - b < CLEARANCE) return b - HALF_WIDTH - CLEARANCE;
  return v;
}

function createBody(ticker, onError) {
  return function inject(bot) {
    const client = bot._client;
    const world = new BotWorld(bot);
    bot.terrain = world;
    client.world = world;
    client.onBeat = (at) => ticker.heard(at);
    let physics = engines.get(bot.version);
    if (!physics) { physics = Physics(bot.registry, world.physicsWorld); engines.set(bot.version, physics); }
    bot.physics = physics;

    const everyTick = bot.supportFeature('positionUpdateSentEveryTick');
    const control = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
    bot.physicsEnabled = true;
    bot.jumpQueued = false;
    bot.jumpTicks = 0;
    bot.mover = null;           // set by the navigator: decides the controls each tick
    let active = false;         // the server has placed us and we may simulate
    Object.defineProperty(bot, 'placed', { get: () => active });
    let item = null;            // our slot in the ticker
    let state = null;           // PlayerState reused from tick to tick
    let refreshIn = 0;          // ticks until effects/armour are read again
    let restTicks = 0;          // how long we have been standing perfectly still
    let deadTicks = 21;
    let look = null;            // pending gradual look: { yaw, pitch, done }
    const sent = { x: NaN, y: NaN, z: NaN, yaw: NaN, pitch: NaN, onGround: false, time: 0 };

    /* ---------------------------- simulation ---------------------------- */
    function simulate(ent) {
      if (!state || --refreshIn <= 0) { state = new PlayerState(bot, control); refreshIn = 40; }
      const s = state;
      ent.position.x = clearOfWalls(ent.position.x);
      ent.position.z = clearOfWalls(ent.position.z);
      s.pos = ent.position; s.vel = ent.velocity;
      s.onGround = ent.onGround;
      s.isInWater = ent.isInWater; s.isInLava = ent.isInLava; s.isInWeb = ent.isInWeb;
      s.elytraFlying = false;
      s.jumpTicks = bot.jumpTicks; s.jumpQueued = bot.jumpQueued;
      s.attributes = ent.attributes; s.yaw = ent.yaw; s.pitch = ent.pitch; s.control = control;
      physics.simulatePlayer(s, world.physicsWorld);
      ent.onGround = s.onGround;
      ent.isInWater = s.isInWater; ent.isInLava = s.isInLava; ent.isInWeb = s.isInWeb;
      ent.isCollidedHorizontally = s.isCollidedHorizontally; ent.isCollidedVertically = s.isCollidedVertically;
      bot.jumpTicks = s.jumpTicks; bot.jumpQueued = s.jumpQueued;
    }

    function step(now) {
      if (client.state !== 'play' || !active) return;
      const ent = bot.entity;
      if (!ent || !Number.isFinite(ent.position.x)) return;
      if (!world.loadedAt(ent.position.x, ent.position.z)) return; // never walk into unsent terrain
      if (bot.mover) bot.mover.tick(ent);
      if (look) {
        ent.yaw = turnToward(ent.yaw, look.yaw);
        ent.pitch = turnToward(ent.pitch, look.pitch);
        if (Math.abs(angleDelta(look.yaw, ent.yaw)) < 0.01 && Math.abs(look.pitch - ent.pitch) < 0.01) finishLook();
      }
      if (bot.physicsEnabled) {
        const v = ent.velocity;
        const busy = control.forward || control.back || control.left || control.right || control.jump || bot.jumpQueued ||
          !ent.onGround || Math.abs(v.x) > 0.003 || Math.abs(v.z) > 0.003;
        restTicks = busy ? 0 : restTicks + 1;
        // Standing still: look at the ground again a few times a second, in
        // case somebody dug it away, and otherwise leave the CPU alone.
        if (restTicks < 8 || restTicks % 8 === 0) simulate(ent);
        if (bot.listenerCount('physicsTick')) bot.emit('physicsTick');
      }
      sendPosition(ent, now);
    }
    function tick(now) { try { step(now); } catch (e) { onError(e, bot); } }

    /* -------------------------- position packets ------------------------ */
    function sendPosition(ent, now) {
      if (bot.isAlive === true) deadTicks = 0;
      else if (bot.isAlive === false && deadTicks <= 20) deadTicks++;
      if (deadTicks >= 20) return;
      const p = ent.position;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return;
      const yaw = Math.fround(toNotchYaw(ent.yaw)), pitch = Math.fround(toNotchPitch(ent.pitch));
      const onGround = ent.onGround;
      const moved = p.x !== sent.x || p.y !== sent.y || p.z !== sent.z || now - sent.time >= 975;
      const turned = yaw !== sent.yaw || pitch !== sent.pitch;
      if (moved && turned) writeMove('position_look', p, yaw, pitch, onGround, now);
      else if (moved) writeMove('position', p, yaw, pitch, onGround, now);
      else if (turned) writeMove('look', null, yaw, pitch, onGround, now);
      else if (everyTick || onGround !== sent.onGround) {
        client.write('flying', { onGround, flags: { onGround, hasHorizontalCollision: undefined } });
        sent.onGround = onGround;
      }
    }
    function writeMove(name, p, yaw, pitch, onGround, now) {
      if (p) { sent.x = p.x; sent.y = p.y; sent.z = p.z; sent.time = now; }
      if (name !== 'position') { sent.yaw = yaw; sent.pitch = pitch; }
      sent.onGround = onGround;
      client.write(name, { x: sent.x, y: sent.y, z: sent.z, yaw: sent.yaw, pitch: sent.pitch, onGround, flags: { onGround, hasHorizontalCollision: undefined } });
    }

    /* ------------------------------ looking ------------------------------ */
    function finishLook() { const l = look; look = null; if (l) l.done(); }
    bot.look = (yaw, pitch, force) => {
      finishLook();
      const ent = bot.entity;
      if (!ent) return Promise.resolve();
      if (force) { ent.yaw = yaw; ent.pitch = pitch; return Promise.resolve(); }
      return new Promise((resolve) => { look = { yaw, pitch, done: resolve }; });
    };
    bot.lookAt = (point, force) => {
      const e = bot.entity, dx = point.x - e.position.x, dz = point.z - e.position.z;
      const dy = point.y - e.position.y - (e.eyeHeight || 1.62);
      return bot.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)), force);
    };
    // Used by the navigator: aim there a little more every tick.
    bot.steer = (ent, yaw, pitch) => {
      if (look) finishLook();
      ent.yaw = turnToward(ent.yaw, yaw);
      ent.pitch = turnToward(ent.pitch, pitch);
      return Math.abs(angleDelta(yaw, ent.yaw));
    };

    /* ------------------------------ controls ----------------------------- */
    const stringActions = bot.supportFeature('entityActionUsesStringMapper');
    const inputPacket = bot.supportFeature('newPlayerInputPacket');
    bot.setControlState = (name, on) => {
      if (!(name in control)) throw new Error(`invalid control: ${name}`);
      on = !!on;
      if (control[name] === on) return;
      control[name] = on;
      restTicks = 0;
      if (name === 'jump' && on) bot.jumpQueued = true;
      else if (name === 'sprint') {
        client.write('entity_action', {
          entityId: bot.entity.id, jumpBoost: 0,
          actionId: stringActions ? (on ? 'start_sprinting' : 'stop_sprinting') : (on ? 3 : 4)
        });
      } else if (name === 'sneak') {
        if (inputPacket) client.write('player_input', { inputs: { shift: on } });
        else client.write('entity_action', { entityId: bot.entity.id, actionId: on ? 0 : 1, jumpBoost: 0 });
      }
    };
    bot.getControlState = (name) => control[name];
    bot.clearControlStates = () => { for (const name in control) bot.setControlState(name, false); };
    bot.controlState = {};
    for (const name of Object.keys(control)) {
      Object.defineProperty(bot.controlState, name, { get: () => control[name], set: (v) => bot.setControlState(name, v) });
    }
    bot.waitForTicks = async (n) => {
      if (n <= 0) return;
      await new Promise((resolve) => {
        const on = () => { if (--n <= 0) { bot.removeListener('physicsTick', on); resolve(); } };
        bot.on('physicsTick', on);
      });
    };

    /* -------------------------- server corrections ----------------------- */
    let diedAt = 0;
    client.on('position', (packet) => {
      const ent = bot.entity;
      ent.height = 1.8;
      const v = ent.velocity, p = ent.position, f = packet.flags;
      const rel = typeof f === 'object' && f !== null
        ? { x: f.x, y: f.y, z: f.z, yaw: f.yaw, pitch: f.pitch }
        : { x: f & 1, y: f & 2, z: f & 4, yaw: f & 8, pitch: f & 16 };
      v.set(rel.x ? v.x : 0, rel.y ? v.y : 0, rel.z ? v.z : 0);
      p.set(rel.x ? p.x + packet.x : packet.x, rel.y ? p.y + packet.y : packet.y, rel.z ? p.z + packet.z : packet.z);
      const yaw = (rel.yaw ? toNotchYaw(ent.yaw) : 0) + packet.yaw;
      const pitch = (rel.pitch ? toNotchPitch(ent.pitch) : 0) + packet.pitch;
      ent.yaw = fromNotchYaw(yaw);
      ent.pitch = fromNotchPitch(pitch);
      ent.onGround = false;
      finishLook();
      restTicks = 0;
      if (bot.supportFeature('teleportUsesOwnPacket')) client.write('teleport_confirm', { teleportId: packet.teleportId });
      const reply = () => {
        writeMove('position_look', p, yaw, pitch, ent.onGround, 0);
        active = true;
        bot.jumpTicks = 0;
        bot.emit('forcedMove');
      };
      // Right after a respawn some servers kick a client that answers at once.
      if (diedAt && Date.now() - diedAt < 2000) { diedAt = 0; setTimeout(() => { if (client.state === 'play') reply(); }, 1500); }
      else reply();
    });
    client.on('player_rotation', (packet) => {
      bot.entity.yaw = fromNotchYaw(packet.yaw);
      bot.entity.pitch = fromNotchPitch(packet.pitch);
    });
    client.on('explosion', (e) => {
      if (!bot.physicsEnabled || bot.game.gameMode === 'creative' || !bot.entity) return;
      const k = e.playerKnockback;
      if (k) bot.entity.velocity.translate(k.x, k.y, k.z);
      else if ('playerMotionX' in e) bot.entity.velocity.translate(e.playerMotionX, e.playerMotionY, e.playerMotionZ);
      restTicks = 0;
    });
    client.on('entity_velocity', (packet) => { if (bot.entity && packet.entityId === bot.entity.id) restTicks = 0; });

    const refresh = () => { refreshIn = 0; };
    bot.on('entityEffect', refresh);
    bot.on('entityEffectEnd', refresh);
    bot.on('entityAttributes', (ent) => {
      if (ent !== bot.entity) return;
      for (const key in ent.attributes) {
        const a = ent.attributes[key];
        a.modifiers = (a.modifiers || []).filter((m) => !SPRINT_IDS.has(String(m.uuid)));
      }
    });

    const nameWorld = () => { client.worldKey = `${bot.game.dimension}|${bot.game.minY}|${bot.game.height}|`; };
    bot.on('game', nameWorld);
    bot.on('mount', () => { active = false; });
    bot.on('respawn', () => { active = false; });
    bot.on('death', () => { active = false; diedAt = Date.now(); });
    bot.on('login', () => {
      active = false; state = null;
      if (!item) item = ticker.add(tick);
    });
    client.on('start_configuration', () => { active = false; });
    bot.on('end', () => { if (item) ticker.remove(item); item = null; active = false; finishLook(); });
  };
}

module.exports = { createBody, angleDelta, clearOfWalls };
