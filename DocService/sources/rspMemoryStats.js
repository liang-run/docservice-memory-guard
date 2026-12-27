/*
 * Added by ReSource Pro, 2026-12: periodic "rsp memory stats" log line for the in-memory runtime
 * (heap, connections, memory guard, change volume, garbage collection, event loop delay, conversions).
 * This file is part of a modified version of ONLYOFFICE Document Server and is licensed under the
 * GNU Affero General Public License v3 (SPDX-License-Identifier: AGPL-3.0-only), the same license as the original Program.
 */

'use strict';

const v8 = require('v8');
const {PerformanceObserver, monitorEventLoopDelay, constants: perfConstants} = require('perf_hooks');
const operationContext = require('../../Common/sources/operationContext');
const memoryGuard = require('../../Common/sources/runtime/memoryGuard');
const taskQueueMemory = require('../../Common/sources/taskqueueMemory');
const memoryConnector = require('./databaseConnectors/memoryConnector');
const rspExtensions = require('./rspExtensions');

const CFG_INTERVAL = 'rspExtensions.memoryStats.intervalSeconds';
const CFG_TOP_DOCS = 'rspExtensions.memoryStats.topDocs';
const LOG_PREFIX = 'rsp memory stats';
const DEFAULT_INTERVAL_SECONDS = 300;
const MIN_INTERVAL_SECONDS = 10;
const DEFAULT_TOP_DOCS = 3;
const MAX_TOP_DOCS = 10;
const FIRST_DELAY_MS = 60 * 1000;
const RECHECK_DELAY_MS = 60 * 1000;
// production log format truncates a message at 10000 characters
const MAX_MESSAGE_LENGTH = 9800;
const MB = 1024 * 1024;
const NS_PER_MS = 1e6;

const PROCESS_START_ISO = new Date(Date.now() - process.uptime() * 1000).toISOString();

let timer = null;
let started = false;
let failureWarned = false;
let periodStartMs = Date.now();
let gcObserver = null;
let loopHistogram = null;
let gcTracker = null;
let getConnectionsFn = () => [];

function toMB(value) {
  return Math.round((value / MB) * 10) / 10;
}

/**
 * Nearest-rank percentile of an ascending sorted array.
 * @param {number[]} sortedAsc
 * @param {number} p 0..100
 * @returns {number} 0 for an empty array
 */
function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) {
    return 0;
  }
  const rank = Math.max(1, Math.ceil((p / 100) * sortedAsc.length));
  return sortedAsc[Math.min(rank, sortedAsc.length) - 1];
}

/**
 * Summarize the per-document change statistics.
 * @param {Array<{docId: string, count: number, chars: number}>} docStats from memoryConnector.getChangeStoreStats
 * @param {number} topDocs how many of the largest documents to list
 * @param {Set<string>} editingDocIds docIds that currently have an editable connection
 * @returns {object} only document keys are reported, never users
 */
function summarizeChanges(docStats, topDocs, editingDocIds) {
  const chars = docStats.map(d => d.chars).sort((a, b) => a - b);
  let totalCount = 0;
  let totalChars = 0;
  let orphanDocs = 0;
  let orphanChars = 0;
  for (const d of docStats) {
    totalCount += d.count;
    totalChars += d.chars;
    if (!editingDocIds.has(d.docId)) {
      orphanDocs++;
      orphanChars += d.chars;
    }
  }
  const top = [...docStats]
    .sort((a, b) => b.chars - a.chars)
    .slice(0, topDocs)
    .map(d => ({key: d.docId, count: d.count, chars: d.chars}));
  return {
    docs: docStats.length,
    count: totalCount,
    chars: totalChars,
    docChars: {p50: percentile(chars, 50), p90: percentile(chars, 90), p99: percentile(chars, 99), max: chars.length ? chars[chars.length - 1] : 0},
    top,
    noEditorDocs: orphanDocs,
    noEditorChars: orphanChars
  };
}

/**
 * Count editor and read-only connections; a connection counts as editing under the same rule as the memory guard.
 * @param {Array<object>} connections
 * @returns {{editing: number, viewing: number, editableDocIds: Set<string>}}
 */
function summarizeConnections(connections) {
  const editableDocIds = new Set();
  let editing = 0;
  let viewing = 0;
  for (const c of connections || []) {
    if (!c || !c.user) {
      continue;
    }
    if (!c.user.view && !c.isCloseCoAuthoring) {
      editing++;
      if (c.docId) {
        editableDocIds.add(c.docId);
      }
    } else {
      viewing++;
    }
  }
  return {editing, viewing, editableDocIds};
}

/**
 * Read an integer from an environment value; null when missing or not a number.
 * @param {string|undefined} value
 * @returns {number|null}
 */
function parseEnvNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Heap settings passed by the start script through the environment.
 * @param {object} env process.env or a stand-in
 * @returns {{settingMB: number|null, source: string|null, runtimeValue: number|string|null, machineMemMB: number|null}}
 */
function readHeapSettingFromEnv(env) {
  const runtimeRaw = env.RSP_HEAP_RUNTIME_VALUE;
  const runtimeNumber = parseEnvNumber(runtimeRaw);
  const hasRuntimeRaw = runtimeRaw !== undefined && String(runtimeRaw).trim() !== '';
  return {
    settingMB: parseEnvNumber(env.RSP_HEAP_SETTING_MB),
    source: env.RSP_HEAP_SOURCE ? String(env.RSP_HEAP_SOURCE) : null,
    runtimeValue: runtimeNumber !== null ? runtimeNumber : hasRuntimeRaw ? String(runtimeRaw) : null,
    machineMemMB: parseEnvNumber(env.RSP_MACHINE_MEM_MB)
  };
}

/**
 * Read the stats interval and top document count from a context whose runtime config is loaded.
 * @param {operationContext.Context} ctx
 * @returns {{intervalSeconds: number, topDocs: number}} intervalSeconds 0 means paused
 */
function readStatsConfig(ctx) {
  return normalizeStatsConfig(ctx.getCfg(CFG_INTERVAL, DEFAULT_INTERVAL_SECONDS), ctx.getCfg(CFG_TOP_DOCS, DEFAULT_TOP_DOCS));
}

function normalizeStatsConfig(rawInterval, rawTopDocs) {
  let intervalSeconds = Number(rawInterval);
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 0) {
    intervalSeconds = DEFAULT_INTERVAL_SECONDS;
  } else if (intervalSeconds > 0) {
    intervalSeconds = Math.max(MIN_INTERVAL_SECONDS, intervalSeconds);
  }
  let topDocs = Math.floor(Number(rawTopDocs));
  if (!Number.isFinite(topDocs)) {
    topDocs = DEFAULT_TOP_DOCS;
  }
  return {intervalSeconds, topDocs: Math.min(MAX_TOP_DOCS, Math.max(0, topDocs))};
}

/**
 * Accumulates garbage collection entries of one period.
 */
class GcTracker {
  constructor() {
    this.heapUsedAfterMajorGc = null;
    this.heapAfterMajorGcAtMs = null;
    this.reset();
  }
  reset() {
    this.major = {count: 0, totalMs: 0, maxMs: 0};
    this.minor = {count: 0, totalMs: 0, maxMs: 0};
    this.other = {count: 0, totalMs: 0, maxMs: 0};
  }
  /**
   * @param {number} kind perf_hooks.constants.NODE_PERFORMANCE_GC_* value
   * @param {number} durationMs
   * @param {number} [heapUsedBytes] used heap observed when the entry was delivered
   * @param {number} [nowMs]
   */
  record(kind, durationMs, heapUsedBytes, nowMs) {
    let bucket = this.other;
    if (kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR) {
      bucket = this.major;
      if (heapUsedBytes !== undefined) {
        this.heapUsedAfterMajorGc = heapUsedBytes;
        this.heapAfterMajorGcAtMs = nowMs === undefined ? Date.now() : nowMs;
      }
    } else if (kind === perfConstants.NODE_PERFORMANCE_GC_MINOR) {
      bucket = this.minor;
    }
    bucket.count++;
    bucket.totalMs += durationMs;
    bucket.maxMs = Math.max(bucket.maxMs, durationMs);
  }
  /**
   * @returns {{major: object, minor: object, other: object}} counters of the period; starts a new period
   */
  drain() {
    const round = b => ({count: b.count, totalMs: Math.round(b.totalMs), maxMs: Math.round(b.maxMs)});
    const snapshot = {major: round(this.major), minor: round(this.minor), other: round(this.other)};
    this.reset();
    return snapshot;
  }
}

/**
 * Keep the serialized message under the log truncation limit by dropping the top document list first.
 * @param {object} obj stats object; obj.changes.top is shortened in place when needed
 * @returns {string} JSON text
 */
function fitJson(obj) {
  let text = JSON.stringify(obj);
  const top = obj.changes && obj.changes.top;
  while (text.length + LOG_PREFIX.length + 2 > MAX_MESSAGE_LENGTH && Array.isArray(top) && top.length > 0) {
    top.pop();
    text = JSON.stringify(obj);
  }
  return text;
}

function startObservers() {
  gcTracker = new GcTracker();
  try {
    gcObserver = new PerformanceObserver(list => {
      const heapUsed = v8.getHeapStatistics().used_heap_size;
      for (const entry of list.getEntries()) {
        const kind = entry.detail && entry.detail.kind !== undefined ? entry.detail.kind : entry.kind;
        gcTracker.record(kind, entry.duration, heapUsed);
      }
    });
    gcObserver.observe({entryTypes: ['gc']});
  } catch (err) {
    gcObserver = null;
    operationContext.global.logger.warn('rsp memory stats: gc observer is not available: %s', err.message);
  }
  loopHistogram = monitorEventLoopDelay({resolution: 20});
  loopHistogram.enable();
}

function collectHeap(env) {
  const heapStats = v8.getHeapStatistics();
  const mem = process.memoryUsage();
  const afterMajor = gcTracker.heapUsedAfterMajorGc;
  return {
    usedMB: toMB(heapStats.used_heap_size),
    totalMB: toMB(heapStats.total_heap_size),
    limitMB: toMB(heapStats.heap_size_limit),
    afterMajorGcMB: afterMajor === null ? null : toMB(afterMajor),
    afterMajorGcAgeSec: gcTracker.heapAfterMajorGcAtMs === null ? null : Math.round((Date.now() - gcTracker.heapAfterMajorGcAtMs) / 1000),
    rssMB: toMB(mem.rss),
    externalMB: toMB(mem.external),
    arrayBuffersMB: toMB(mem.arrayBuffers),
    setting: readHeapSettingFromEnv(env)
  };
}

function collectGuard(settings, heapLimitBytes) {
  const p = settings.policy;
  const budget = memoryGuard.computeDocumentBudget(settings.maxChangesSizeBytes, p);
  return {
    budgetMB: toMB(budget),
    docLimit: memoryGuard.computeEffectiveDocLimit(heapLimitBytes, budget, p),
    configured: settings.configured,
    retained: settings.retained,
    maxChangesSizeMB: toMB(settings.maxChangesSizeBytes || 0),
    divisor: p.budgetDivisor,
    minBudgetMB: toMB(p.minDocumentBudgetBytes),
    baseReserveMB: toMB(p.baseReserveBytes),
    capacityRatio: p.heapCapacityRatio,
    pressureRatio: p.heapPressureRatio
  };
}

function nsToMs(ns) {
  return Number.isFinite(ns) && ns < Number.MAX_SAFE_INTEGER ? Math.round(ns / NS_PER_MS) : 0;
}

function collectEventLoop() {
  const snapshot = {p99Ms: nsToMs(loopHistogram.percentile(99)), maxMs: nsToMs(loopHistogram.max)};
  loopHistogram.reset();
  return snapshot;
}

/**
 * Gather one statistics snapshot. Heavy parts (change store walk) are timed by the caller through elapsedMs.
 * @param {operationContext.Context} ctx context with the runtime config loaded
 * @param {number} topDocs
 * @returns {Promise<object>}
 */
async function collectStats(ctx, topDocs) {
  const startedAt = Date.now();
  if (!gcTracker || !loopHistogram) {
    startObservers();
  }
  const connections = getConnectionsFn();
  const conn = summarizeConnections(connections);
  const settings = await rspExtensions.resolveGuardSettings(ctx);
  const heap = collectHeap(process.env);
  const changes = summarizeChanges(memoryConnector.getChangeStoreStats(), topDocs, conn.editableDocIds);
  const queue = taskQueueMemory.getQueueStats(true);
  const periodSeconds = Math.round((startedAt - periodStartMs) / 1000);
  periodStartMs = startedAt;
  const stats = {
    v: 1,
    periodSeconds,
    startTime: PROCESS_START_ISO,
    uptimeSeconds: Math.round(process.uptime()),
    heap,
    connections: {
      editableDocs: memoryGuard.countOpenEditableDocs(connections),
      editing: conn.editing,
      viewing: conn.viewing
    },
    guard: collectGuard(settings, v8.getHeapStatistics().heap_size_limit),
    rejections: rspExtensions.drainRejections(),
    changes,
    gc: gcTracker.drain(),
    eventLoop: collectEventLoop(),
    conversion: {
      tasks: queue.added,
      started: queue.started,
      completed: queue.completed,
      queued: queue.queued,
      inFlight: queue.inFlight,
      maxWaitMs: queue.maxWaitMs,
      maxExecMs: queue.maxExecMs
    }
  };
  stats.elapsedMs = Date.now() - startedAt;
  return stats;
}

/** Throw away the counters of a paused period so the first line after a pause covers a short, known period. */
function discardPeriod() {
  periodStartMs = Date.now();
  gcTracker.drain();
  rspExtensions.drainRejections();
  taskQueueMemory.getQueueStats(true);
  loopHistogram.reset();
}

/**
 * One timer tick: fresh context with the runtime config loaded, then read the settings and log one line.
 * @param {function(): operationContext.Context} [createContext] context factory, replaceable in tests
 * @returns {Promise<number>} delay in milliseconds before the next tick
 */
async function runOnce(createContext = () => new operationContext.Context()) {
  const ctx = createContext();
  await ctx.initTenantCache();
  const {intervalSeconds, topDocs} = readStatsConfig(ctx);
  if (intervalSeconds === 0) {
    discardPeriod();
    return RECHECK_DELAY_MS;
  }
  const stats = await collectStats(ctx, topDocs);
  ctx.logger.warn('%s: %s', LOG_PREFIX, fitJson(stats));
  return intervalSeconds * 1000;
}

function schedule(delayMs) {
  timer = setTimeout(async () => {
    let nextDelay = RECHECK_DELAY_MS;
    try {
      nextDelay = await runOnce();
      failureWarned = false;
    } catch (err) {
      if (!failureWarned) {
        failureWarned = true;
        operationContext.global.logger.warn('%s: collection failed, will retry: %s', LOG_PREFIX, err && err.stack);
      }
    }
    schedule(nextDelay);
  }, delayMs);
  timer.unref();
}

/**
 * Start the periodic statistics. Does nothing outside the in-memory runtime and when already started.
 * @param {{getConnections: function(): Array<object>}} deps connection list provider (DocsCoServer.getConnections)
 */
function start(deps) {
  if (started || !memoryGuard.isMemoryRuntime()) {
    return;
  }
  started = true;
  if (deps && typeof deps.getConnections === 'function') {
    getConnectionsFn = deps.getConnections;
  }
  periodStartMs = Date.now();
  startObservers();
  schedule(FIRST_DELAY_MS);
}

function stop() {
  started = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (gcObserver) {
    gcObserver.disconnect();
    gcObserver = null;
  }
  gcTracker = null;
  if (loopHistogram) {
    loopHistogram.disable();
    loopHistogram = null;
  }
}

module.exports = {
  start,
  stop,
  percentile,
  summarizeChanges,
  summarizeConnections,
  parseEnvNumber,
  readHeapSettingFromEnv,
  normalizeStatsConfig,
  fitJson,
  GcTracker,
  collectStats,
  _runOnce: runOnce
};
