'use strict';

/*
 * world.js — fast, read-only view of the terrain around a bot.
 *
 * The stock lookup builds a full Block object (biome, light, properties, block
 * entity…) for every block it touches. Physics touches dozens per tick and a
 * path search tens of thousands, which is where the old engine spent most of
 * its time. Here a block state is classified once per version and every later
 * lookup is an array read.
 */

const { Vec3 } = require('vec3');

// What a path planner needs to know about a block state.
const PASS = 0;     // nothing to collide with
const SOLID = 1;    // has a collision shape
const WATER = 2;
const DANGER = 3;   // lava, fire, cactus… never walk into or onto it
const CLIMB = 4;    // ladder, vines, scaffolding

const CLIMBABLE = new Set(['ladder', 'vine', 'scaffolding', 'weeping_vines', 'weeping_vines_plant',
  'twisting_vines', 'twisting_vines_plant', 'cave_vines', 'cave_vines_plant']);
const DANGEROUS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire', 'cactus', 'magma_block', 'magma',
  'campfire', 'soul_campfire', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'cobweb', 'web',
  'nether_portal', 'portal', 'end_portal', 'end_gateway', 'pointed_dripstone', 'lava_cauldron']);
const WATERY = new Set(['water', 'flowing_water', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass', 'bubble_column']);

class StateInfo {
  constructor(block) {
    this.type = block.type;
    this.metadata = block.metadata;
    this.name = block.name;
    this.shapes = block.shapes || [];
    this.boundingBox = block.boundingBox;
    this.isWaterlogged = !!block.isWaterlogged;
    this.properties = block._properties || {};
    let top = 0, bottom = 1;
    for (const s of this.shapes) { if (s[4] > top) top = s[4]; if (s[1] < bottom) bottom = s[1]; }
    this.top = this.shapes.length ? top : 0;
    this.bottom = this.shapes.length ? bottom : 1;
    if (DANGEROUS.has(block.name)) this.kind = DANGER;
    else if (WATERY.has(block.name) || (this.isWaterlogged && !this.shapes.length)) this.kind = WATER;
    else if (CLIMBABLE.has(block.name)) this.kind = CLIMB;
    else this.kind = this.shapes.length ? SOLID : PASS;
    // Physics never asks where a block without shapes is (water excepted), so
    // one shared instance serves every such lookup.
    this.shareable = !this.shapes.length && this.kind !== WATER && !this.isWaterlogged;
    this.shared = this.shareable ? new PhysicsBlock(this, new Vec3(0, 0, 0)) : null;
  }
}

// The subset of prismarine-block that prismarine-physics reads.
class PhysicsBlock {
  constructor(info, position) {
    this.type = info.type;
    this.metadata = info.metadata;
    this.name = info.name;
    this.shapes = info.shapes;
    this.boundingBox = info.boundingBox;
    this.isWaterlogged = info.isWaterlogged;
    this._properties = info.properties;
    this.position = position;
  }
  getProperties() { return this._properties; }
}

const tables = new Map(); // version -> { infos, Block }
function tableFor(bot) {
  let t = tables.get(bot.version);
  if (!t) { t = { infos: [], Block: require('prismarine-block')(bot.registry) }; tables.set(bot.version, t); }
  return t;
}

const columnKey = (cx, cz) => cx * 8388608 + cz;

class BotWorld {
  constructor(bot) {
    this.bot = bot;
    this.table = tableFor(bot);
    this.infos = this.table.infos;
    this.columns = new Map();
    this.lastKey = NaN; this.lastCol = null;
    this.revision = 0;          // bumped whenever terrain near the bot changes
    this.paletted = bot.registry.version['>=']('1.18');
    this.probe = new Vec3(0, 0, 0);
    bot.on('chunkColumnLoad', (p) => {
      const cx = p.x >> 4, cz = p.z >> 4;
      this.columns.set(columnKey(cx, cz), bot.world.getColumn(cx, cz));
      this.lastKey = NaN;
    });
    bot.on('chunkColumnUnload', (p) => { this.columns.delete(columnKey(p.x >> 4, p.z >> 4)); this.lastKey = NaN; });
    bot.on('blockUpdate', () => { this.revision++; });
    this.physicsWorld = { getBlock: (pos) => this.physicsBlock(pos) };
  }

  /* chunk sharing (called by LeanClient) */
  useColumn(cx, cz, col) { this.bot.world.setColumn(cx, cz, col); }
  shareColumn(hash, cx, cz) {
    const col = this.bot.world && this.bot.world.getColumn(cx, cz);
    if (col) require('./net').chunkCache.set(hash, cx, cz, col);
  }

  column(cx, cz) {
    const k = columnKey(cx, cz);
    if (k === this.lastKey) return this.lastCol;
    const c = this.columns.get(k) || null;
    this.lastKey = k; this.lastCol = c;
    return c;
  }
  loadedAt(x, z) { return this.column(Math.floor(x) >> 4, Math.floor(z) >> 4) !== null; }

  // Block state info at integer coordinates, or null where nothing is loaded.
  at(x, y, z) {
    const col = this.column(x >> 4, z >> 4);
    if (col === null) return null;
    let id;
    if (this.paletted) {
      const rel = y - col.minY;
      const sec = col.sections[rel >> 4];
      id = sec && rel >= 0 ? sec.data.get((rel & 15) << 8 | (z & 15) << 4 | (x & 15)) : 0;
    } else {
      if (y < 0 || y > 255) id = 0; // before 1.18 every world was this high
      else { const p = this.probe; p.x = x & 15; p.y = y; p.z = z & 15; id = col.getBlockStateId(p); }
    }
    return this.infos[id] || this._classify(id);
  }
  _classify(id) {
    return (this.infos[id] = new StateInfo(this.table.Block.fromStateId(id, 0)));
  }

  physicsBlock(pos) {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    const info = this.at(x, y, z);
    if (info === null) return null;
    return info.shared || new PhysicsBlock(info, new Vec3(x, y, z));
  }
}

module.exports = { BotWorld, PASS, SOLID, WATER, DANGER, CLIMB };
