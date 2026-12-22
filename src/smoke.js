'use strict';

/* Headless sanity check for the non-Electron logic (engine + versions).
 * Run with: npm run smoke
 */

const BotManager = require('./bot-manager');
const versions = require('./versions');
const { expandChat, loadedRadius } = require('./engine/swarm');
const { Search, roomToJump } = require('./engine/pathfind');
const { clearOfWalls } = require('./engine/body');
const { infoFor } = require('./engine/net');
const { advise } = require('./advisor');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A world made of full blocks wherever solid(x, y, z) says so.
const BLOCK = { kind: 1, top: 1, bottom: 0 }, AIR = { kind: 0, top: 0, bottom: 1 };
const terrain = (solid) => ({ at: (x, y, z) => (solid(x, y, z) ? BLOCK : AIR) });

(async () => {
  let fail = 0;
  const check = (what, ok, detail) => {
    if (ok) console.log('OK: ' + what);
    else { console.error('FAIL: ' + what + (detail ? ' -> ' + detail : '')); fail++; }
  };

  // 1) BotManager constructs and sanitizes/caps input.
  const events = [];
  const bm = new BotManager((e) => events.push(e));

  // over-limit values must be clamped
  const res = bm.start({
    host: '', // invalid on purpose
    count: 9999,
    durationMin: 999
  });
  if (res.ok || res.error !== 'no-host') {
    console.error('FAIL: empty host should be rejected'); fail++;
  } else {
    console.log('OK: empty host rejected');
  }

  // sanitize caps (access via internal for the test)
  const c = bm._sanitize({ host: 'localhost', count: 9999, durationMin: 99999, joinDelay: -5 });
  if (c.count !== 1000) { console.error('FAIL: bot cap', c.count); fail++; }
  else console.log('OK: bot count capped at 1000');
  if (c.durationMin !== 1440) { console.error('FAIL: duration cap', c.durationMin); fail++; }
  else console.log('OK: duration capped at 1440 min (24 h)');
  if (c.joinDelay !== 0) { console.error('FAIL: negative delay', c.joinDelay); fail++; }
  else console.log('OK: negative join delay clamped to 0');

  // 1b) chat placeholders resolve against the bot's current position.
  const fakeBot = { entity: { position: { x: 12.9, y: 64, z: -7.2 } } };
  check('{coordinates} expands to the live position', expandChat('at {coordinates} (x={x})', fakeBot) === 'at 12 64 -8 (x=12)');
  check('chat text without placeholders is untouched', expandChat('plain text', fakeBot) === 'plain text');
  check('{coords} degrades to "?" before spawn', expandChat('{coords}', {}) === '?');

  // 1c) movement stays inside the chunks the server actually sent.
  check('roam/goto legs bounded by the loaded chunk radius', loadedRadius(8) === 112);

  // 1d) a body leaning against a wall must not count as inside it, or the
  // physics lets it walk through and the server drags it back.
  check('wall contact stays clear of the block', [2.3, -31.7, 100000.3].every((v) => clearOfWalls(v) - 0.3 >= Math.floor(v)) &&
    [1.7, -32.3, 100000.7].every((v) => clearOfWalls(v) + 0.3 <= Math.ceil(v)));

  // 1e) path planning on small synthetic worlds (floor at y=64).
  const plan = (world, from, to, opts) => {
    const q = new Search(world, from, { x: to.x + 0.5, z: to.z + 0.5, r: 0.8, y: to.y, yr: 1.2 }, { maxNodes: 6000, ...opts });
    q.run(Infinity);
    return { q, route: q.status === 'none' ? [] : q.path({ x: from.x + 0.5, z: from.z + 0.5, h: from.y }) };
  };
  const at = (x, y, z) => ({ x, y, z });
  const ground = (x, y) => y < 64;
  const open = plan(terrain(ground), at(0, 64, 0), at(20, 64, 7));
  check('open ground is crossed in one straight line', open.q.status === 'found' && open.route.length === 1);
  const door = plan(terrain((x, y, z) => ground(x, y) || (z === 5 && x !== 9 && Math.abs(x) < 14 && y < 68)), at(0, 64, 0), at(0, 64, 10));
  check('a wall is passed through its only door', door.q.status === 'found' && door.route.some((p) => Math.abs(p.x - 9.5) < 1.2));
  const stairs = plan(terrain((x, y) => y < 64 + Math.max(0, Math.min(6, x))), at(-3, 64, 0), at(9, 70, 0));
  check('a staircase is climbed', stairs.q.status === 'found');
  const gap = plan(terrain((x, y, z) => ground(x, y) && !(z === 5 && y > 60)), at(0, 64, 0), at(0, 64, 9));
  check('a deep one-block gap is jumped', gap.q.status === 'found' && gap.route.some((p) => p.leap));
  const pit = plan(terrain((x, y, z) => ground(x, y) && !(z === 5 && Math.abs(x) < 9 && y > 60)), at(0, 64, 4), at(0, 61, 5));
  check('a pit with no way out is recognised', pit.q.status === 'found' && pit.q.trapped() && !open.q.trapped());
  // Touching the block in front (centre 0.3 away from it) still leaves room to jump.
  const step = terrain((x, y) => y < (x >= 11 ? 65 : 64));
  check('a bot pressed against a step can jump it', roomToJump(step, 10.7, 0.5, 64, 1));

  // 1f) the locator bar advice appears only where the feature exists.
  const advises = (mcVersion, players) => advise({ mcVersion, players, serverType: 'paper' }).some((a) => /locator/i.test(a.title));
  check('locator bar advice: 1.21.6+ with many players only', advises('Paper 1.21.11', 100) && advises('26.1', 60) && !advises('Paper 1.21.4', 100) && !advises('1.21.11', 10) && !advises('', 100));

  // 1g) every protocol version: packets the engine needs are never dropped.
  const NEEDED = ['login', 'respawn', 'position', 'keep_alive', 'map_chunk', 'block_change', 'multi_block_change', 'unload_chunk',
    'update_health', 'open_window', 'window_items', 'set_slot', 'kick_disconnect', 'resource_pack_send', 'add_resource_pack', 'ping', 'start_configuration'];
  const broken = [];
  for (const v of require('minecraft-protocol').supportedVersions) {
    if (v === '1.7') continue; // mineflayer itself starts at 1.8
    const names = require('minecraft-data')(v).protocol.play.toClient.types.packet[1][0].type[1].mappings;
    const info = infoFor(v);
    const lost = Object.keys(names).filter((k) => NEEDED.includes(names[k]) && info.rules[parseInt(k, 16)] !== 0);
    if (info.chunkId < 0 || !info.rules.includes(1) || lost.length) broken.push(v);
  }
  check('packet filter is sound for every supported version', broken.length === 0, broken.join(' '));

  // 1h) the bot threads start, report back and shut down.
  const lines = [];
  const run = new BotManager((e) => { if (e.kind === 'logbatch') lines.push(...e.items); });
  const started = run.start({ host: '127.0.0.1', port: 1, version: '1.21.4', count: 2, scenarios: [] });
  for (let i = 0; i < 100 && !lines.some((l) => /ECONNREFUSED/.test(l.msg)); i++) await sleep(100);
  const thread = run.workers[0] && run.workers[0].worker;
  const exited = new Promise((resolve) => { if (thread) thread.once('exit', () => resolve(true)); setTimeout(resolve, 5000, false); });
  run.stopAll('smoke');
  check('bot thread starts, reports a refused connection and exits', started.ok && lines.some((l) => /ECONNREFUSED/.test(l.msg)) && await exited);

  // 2) versions module returns a shape (may be local fallback offline).
  try {
    const v = await versions.getVersions();
    if (!v || !Array.isArray(v.supported)) { console.error('FAIL: versions shape'); fail++; }
    else console.log(`OK: versions source=${v.source}, count=${v.supported.length}, latest=${v.latest}`);
  } catch (err) {
    console.error('FAIL: versions threw', err.message); fail++;
  }

  console.log(fail === 0 ? '\nSMOKE PASSED' : `\nSMOKE FAILED (${fail})`);
  process.exit(fail === 0 ? 0 : 1);
})();
