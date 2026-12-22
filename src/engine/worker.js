'use strict';

/*
 * worker.js — hosts one Swarm on its own thread.
 *
 * Bots never run on Electron's main thread: a busy swarm must not be able to
 * delay the window, and a busy window must not be able to delay a bot.
 */

const { parentPort, workerData } = require('worker_threads');
const { Swarm } = require('./swarm');

const FLUSH_MS = 150;
const COUNT_MS = 250;

let logs = [];
const log = (level, msg, bot) => {
  logs.push({ level, msg, bot: bot || null, ts: Date.now() });
  if (logs.length > 400) flush();
};
function flush() { if (logs.length) { parentPort.postMessage({ t: 'logs', items: logs }); logs = []; } }

const swarm = new Swarm(workerData.config, { log, fatal: () => { flush(); parentPort.postMessage({ t: 'fatal' }); } });

let sentCounts = '';
function sendCounts() {
  const s = JSON.stringify(swarm.counters);
  if (s !== sentCounts) { sentCounts = s; parentPort.postMessage({ t: 'count', counters: swarm.counters }); }
}
setInterval(flush, FLUSH_MS);
setInterval(sendCounts, COUNT_MS);

// A protocol hiccup in one bot must not take the other bots on this thread down.
process.on('uncaughtException', (e) => swarm._fault(e));
process.on('unhandledRejection', (e) => swarm._fault(e));

parentPort.on('message', (m) => {
  if (m.t === 'connect') { swarm.connect(m.id); }
  else if (m.t === 'update') swarm.update(m.config);
  else if (m.t === 'drop') swarm.drop(m.ids);
  else if (m.t === 'stop') {
    swarm.stop(m.reason);
    // Give the sockets a moment to say goodbye, then free everything at once.
    setTimeout(() => { flush(); process.exit(0); }, 700);
  } else if (m.t === 'health') {
    const { chunkCache } = require('./net');
    parentPort.postMessage({ t: 'health', late: swarm.ticker.late, rest: swarm.ticker.rest, backlog: swarm.planner.backlog, chunks: [chunkCache.hits, chunkCache.misses], heap: process.memoryUsage().heapUsed, faults: [...swarm.faults] });
    swarm.ticker.late = 0;
  }
});
