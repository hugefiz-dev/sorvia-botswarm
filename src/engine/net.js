'use strict';

/*
 * net.js — the network side of a bot, trimmed to what a bot actually uses.
 *
 * A server tells every client about every entity around it, so N bots standing
 * near each other receive N x N movement packets per update. Decoding them is
 * the single biggest cost of a large swarm and a bot has no use for them: it
 * renders nothing. This client therefore looks at the packet id first and
 * throws away what no part of the engine reads, before any parsing happens.
 * The server still sends every byte and the bot still receives it — the load on
 * the server is exactly the same, only our own wasted work is gone.
 *
 * The second big cost is chunks: bots in the same area are sent the same
 * terrain, and decoding it once per bot costs both CPU and memory. Identical
 * chunk packets are recognised by hash and every bot shares one decoded column.
 */

const zlib = require('zlib');
const { performance } = require('perf_hooks');
const { createHash } = require('crypto');
const mc = require('minecraft-protocol');
const minecraftData = require('minecraft-data');

const KEEP = 0;
const DROP = 1;         // nothing in the engine reads this packet
const OWN_VARINT = 2;   // only interesting when it is about the bot itself
const OWN_I32 = 3;      // same, entity id stored as a plain int
const BEAT = 4;         // dropped as well, but its arrival marks the end of a server tick

// Names from every protocol version; a name a version does not have is ignored.
const DROPPED = new Set([
  // other entities
  'rel_entity_move', 'entity_move_look', 'entity_look', 'entity_head_rotation', 'entity_teleport',
  'sync_entity_position', 'entity', 'spawn_entity', 'spawn_entity_living', 'spawn_entity_painting',
  'spawn_entity_experience_orb', 'spawn_entity_weather', 'named_entity_spawn', 'entity_destroy',
  'destroy_entity', 'entity_equipment', 'animation', 'hurt_animation', 'damage_event', 'collect',
  'move_minecart', 'set_projectile_power', 'tracked_waypoint', 'debug_entity_value',
  // sound and visuals
  'world_particles', 'sound_effect', 'named_sound_effect', 'entity_sound_effect', 'stop_sound',
  'world_event', 'block_action', 'block_break_animation', 'update_light', 'map', 'tile_entity_data',
  'chunk_biomes', 'camera', 'update_time', 'update_view_position',
  // HUD, tab list, menus nobody looks at
  'player_info', 'player_remove', 'playerlist_header', 'scoreboard_objective', 'scoreboard_score',
  'scoreboard_display_objective', 'reset_score', 'teams', 'boss_bar', 'title', 'set_title_text',
  'set_title_subtitle', 'set_title_time', 'clear_titles', 'action_bar', 'system_chat', 'chat',
  'experience', 'statistics', 'advancements', 'select_advancement_tab', 'declare_recipes',
  'unlock_recipes', 'recipe_book_add', 'recipe_book_remove', 'recipe_book_settings',
  'craft_recipe_response', 'tab_complete', 'chat_suggestions', 'tags', 'trade_list', 'set_cooldown',
  'world_border', 'initialize_world_border', 'world_border_center', 'world_border_lerp_size',
  'world_border_size', 'world_border_warning_delay', 'world_border_warning_reach',
  'enter_combat_event', 'end_combat_event', 'death_combat_event', 'combat_event',
  'set_ticking_state', 'step_tick', 'server_links', 'custom_report_details', 'simulation_distance'
]);
const OWN_ONLY = new Set([
  'entity_velocity', 'entity_metadata', 'entity_status', 'entity_effect', 'remove_entity_effect',
  'entity_update_attributes', 'update_attributes'
]);

const ECHO = 5;         // the answer to our own timing probe (see Swarm._echo)

// Sent from the server's tick loop and never in reply to something a bot did, so
// their arrival gives away the server's rhythm (see ticker.js).
const TICK_BOUND = new Set(['rel_entity_move', 'entity_move_look', 'entity_look', 'entity_head_rotation',
  'entity_teleport', 'sync_entity_position', 'update_time']);

const EMPTY = Buffer.alloc(0);
const versionInfo = new Map(); // version -> { rules, chunkId, canPing }

// packet id -> rule, read from the protocol definition of that version.
function infoFor(version) {
  let info = versionInfo.get(version);
  if (info) return info;
  info = { rules: [], chunkId: -1, canPing: false };
  try {
    info.canPing = !!minecraftData(version).protocol.play.toServer.types.packet_ping_request;
    const types = minecraftData(version).protocol.play.toClient.types;
    const names = types.packet[1][0].type[1].mappings;
    for (const key of Object.keys(names)) {
      const id = parseInt(key, 16), name = names[key];
      let rule = KEEP;
      if (TICK_BOUND.has(name)) rule = BEAT;
      else if (name === 'statistics') rule = ECHO;
      else if (DROPPED.has(name)) rule = DROP;
      else if (OWN_ONLY.has(name)) {
        const def = types['packet_' + name];
        const first = def && def[1] && def[1][0];
        if (first && first.name === 'entityId') {
          if (first.type === 'varint') rule = OWN_VARINT;
          else if (first.type === 'i32') rule = OWN_I32;
        }
      }
      info.rules[id] = rule;
      if (name === 'map_chunk') info.chunkId = id;
    }
  } catch (_) { info.rules = []; } // unknown layout: keep and parse everything
  versionInfo.set(version, info);
  return info;
}

/* ------------------------------ shared chunks ----------------------------- */
// hash of the raw chunk packet -> the column decoded from it. Columns are held
// weakly: once no bot has the chunk loaded any more, the memory goes away.
class ChunkCache {
  constructor() { this.map = new Map(); this.hits = 0; this.misses = 0; }
  get(key) {
    const e = this.map.get(key);
    if (!e) return null;
    const col = e.ref.deref();
    // A column that has received block changes since it was decoded no longer
    // matches the packet it came from, so it must not be handed to a newcomer.
    if (!col || col.leanDirty) { this.map.delete(key); return null; }
    return { x: e.x, z: e.z, col };
  }
  set(key, x, z, col) {
    col.leanDirty = false;
    if (!col.leanShared) {
      col.leanShared = true;
      const set = col.setBlockStateId;
      col.setBlockStateId = function (pos, id) { this.leanDirty = true; return set.call(this, pos, id); };
    }
    this.map.set(key, { x, z, ref: new WeakRef(col) });
    if (this.map.size > 4096) this.sweep();
  }
  sweep() {
    for (const [k, e] of this.map) { const c = e.ref.deref(); if (!c || c.leanDirty) this.map.delete(k); }
  }
}
const chunkCache = new ChunkCache();

/* --------------------------------- client --------------------------------- */
class LeanClient extends mc.Client {
  constructor(...args) {
    super(...args);
    this.ownEntityId = null;
    this.sawBeat = false;
    this.arrived = 0;             // when the data being handled came in
    this.onEcho = null;
    this.onBeat = null;           // (time) => void, set by the body
    this.worldKey = '';           // set by the body once the dimension is known
    this.on('login', (p) => { this.ownEntityId = p.entityId; });
    const client = this;
    const splitter = this.splitter;
    const original = splitter._transform;
    // In the play state frames are handled right here instead of travelling
    // through three more stream stages; every other state uses the library path.
    splitter._transform = function (chunk, enc, cb) {
      if (client.protocolState !== 'play') return original.call(this, chunk, enc, cb);
      const arrived = client.arrived = performance.now();
      const buf = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      const len = buf.length;
      let o = 0;
      for (;;) {
        let p = o, size = 0, shift = 0, b = 0;
        do {
          if (p >= len) { shift = -1; break; }
          b = buf[p++];
          size |= (b & 127) << shift;
          shift += 7;
        } while (b & 128 && shift < 28);
        if (shift === -1 || p + size > len) break;
        const end = p + size;
        o = end;
        if (client.protocolState === 'play') client._frame(buf, p, end);
        else this.push(buf.subarray(p, end));
      }
      if (client.sawBeat) { client.sawBeat = false; if (client.onBeat) client.onBeat(arrived); }
      this.buffer = o < len ? (o === 0 ? buf : buf.subarray(o)) : EMPTY;
      cb();
    };
  }

  // One complete frame, compressed or not.
  _frame(buf, p, end) {
    const info = infoFor(this.version);
    let body, hash = null;
    if (this.compressor) {
      let raw = 0, shift = 0, b = 0;
      do { b = buf[p++]; raw |= (b & 127) << shift; shift += 7; } while (b & 128 && p < end);
      if (raw === 0) {
        if (this._skippable(info, buf, p, end)) return;
        body = buf.subarray(p, end);
      } else {
        const packed = buf.subarray(p, end);
        // Anything this big is almost certainly terrain: known already?
        if (raw > 2048) {
          hash = this.worldKey + createHash('sha1').update(packed).digest('base64');
          if (this._reuseChunk(hash)) return;
        }
        try { body = zlib.unzipSync(packed, { finishFlush: 2 }); } catch (_) { return; }
        if (this._skippable(info, body, 0, body.length)) return;
      }
    } else {
      if (this._skippable(info, buf, p, end)) return;
      body = buf.subarray(p, end);
    }
    const isChunk = info.chunkId >= 0 && readId(body, 0) === info.chunkId;
    if (isChunk && !hash) {
      hash = this.worldKey + createHash('sha1').update(body).digest('base64');
      if (this._reuseChunk(hash)) return;
    }

    let parsed;
    try { parsed = this.deserializer.parsePacketBuffer(body); }
    catch (e) {
      if (e.partialReadError) return; // same as the library with hideErrors
      this.emit('error', e);
      return;
    }
    if (isChunk) {
      // Light and block entities are megabytes of data per bot that only a
      // renderer needs.
      const c = parsed.data.params;
      c.skyLight = undefined; c.blockLight = undefined;
      if (c.blockEntities !== undefined) c.blockEntities = [];
      chunkCache.misses++;
      this._deliver(parsed);
      if (c.groundUp !== false && this.world) this.world.shareColumn(hash, c.x, c.z);
      return;
    }
    this._deliver(parsed);
  }

  // The base class listens for 'data' to unbundle and emit packets. A listener
  // that throws must cost one packet, not the whole swarm.
  _deliver(parsed) {
    try { this.deserializer.emit('data', parsed); }
    catch (e) { this.emit('error', e); }
  }

  _reuseChunk(hash) {
    if (!this.world) return false;
    const hit = chunkCache.get(hash);
    if (!hit) return false;
    chunkCache.hits++;
    this.world.useColumn(hit.x, hit.z, hit.col);
    return true;
  }

  _skippable(info, buf, p, end) {
    let id = 0, shift = 0, b = 0;
    do { b = buf[p++]; id |= (b & 127) << shift; shift += 7; } while (b & 128 && p < end);
    const rule = info.rules[id];
    if (!rule) return false;
    if (rule === DROP) return true;
    if (rule === BEAT) { this.sawBeat = true; return true; }
    if (rule === ECHO) { if (this.onEcho) this.onEcho(this.arrived); return true; }
    if (this.ownEntityId === null) return false;
    if (rule === OWN_I32) return p + 4 <= end && buf.readInt32BE(p) !== this.ownEntityId;
    let eid = 0; shift = 0;
    do { b = buf[p++]; eid |= (b & 127) << shift; shift += 7; } while (b & 128 && p < end);
    return eid !== this.ownEntityId;
  }
}

// 0 respawns, 1 asks for the statistics. Old versions call the field `payload`.
function clientCommand(client, action) { client.write('client_command', { actionId: action, payload: action }); }

function readId(buf, p) {
  let id = 0, shift = 0, b = 0;
  do { b = buf[p++]; id |= (b & 127) << shift; shift += 7; } while (b & 128 && p < buf.length);
  return id;
}

module.exports = { LeanClient, chunkCache, infoFor, clientCommand };
