/*
 * Added by ReSource Pro, 2026-12: tests for the change store statistics, the in-process queue counters and rspMemoryStats.js.
 * Licensed under the GNU Affero General Public License v3 (SPDX-License-Identifier: AGPL-3.0-only), like the original Program.
 */

'use strict';

const {describe, beforeEach, afterEach, test, expect, jest} = require('@jest/globals');
const path = require('path');
const {constants: perfConstants} = require('perf_hooks');

process.env.NODE_CONFIG_DIR = process.env.NODE_CONFIG_DIR || path.join(__dirname, '..', '..', 'Common', 'config');

const utils = require('../../Common/sources/utils');
const runtimeConfigManager = require('../../Common/sources/runtimeConfigManager');
const InprocTaskQueue = require('../../Common/sources/taskqueueMemory');
const memoryConnector = require('../../DocService/sources/databaseConnectors/memoryConnector');
const rspExtensions = require('../../DocService/sources/rspExtensions');
const rspMemoryStats = require('../../DocService/sources/rspMemoryStats');

const MB = 1024 * 1024;
const user = {id: 'u1', idOriginal: 'u1', username: 'Alice'};

describe('memoryConnector.getChangeStoreStats', () => {
  beforeEach(() => {
    memoryConnector._resetForTests();
  });

  test('empty store gives an empty list', () => {
    expect(memoryConnector.getChangeStoreStats()).toEqual([]);
  });

  test('returns the count and the summed change string length per document without touching the store', async () => {
    const t = new Date();
    await memoryConnector.insertChangesPromise(
      {tenant: 'tn'},
      [
        {change: 'aaaa', time: t},
        {change: 'bb', time: t}
      ],
      'doc-a',
      0,
      user
    );
    await memoryConnector.insertChangesPromise({tenant: 'tn'}, [{change: 'c', time: t}], 'doc-b', 0, user);
    await memoryConnector.insertChangesPromise({tenant: 'other'}, [{change: 'dd', time: t}], 'doc-a', 0, user);

    const before = await memoryConnector.getChangesPromise({tenant: 'tn'}, 'doc-a');
    const stats = memoryConnector.getChangeStoreStats();
    const sorted = [...stats].sort((a, b) => (a.tenant + a.docId).localeCompare(b.tenant + b.docId));
    expect(sorted).toEqual([
      {tenant: 'other', docId: 'doc-a', count: 1, chars: 2},
      {tenant: 'tn', docId: 'doc-a', count: 2, chars: 6},
      {tenant: 'tn', docId: 'doc-b', count: 1, chars: 1}
    ]);
    const after = await memoryConnector.getChangesPromise({tenant: 'tn'}, 'doc-a');
    expect(after).toEqual(before);
  });

  test('documents whose changes were deleted are not listed; non-string data counts as zero', async () => {
    const t = new Date();
    await memoryConnector.insertChangesPromise({tenant: 'tn'}, [{change: 'abc', time: t}], 'doc-a', 0, user);
    await memoryConnector.insertChangesPromise({tenant: 'tn'}, [{change: null, time: t}], 'doc-b', 0, user);
    await memoryConnector.deleteChangesPromise({tenant: 'tn'}, 'doc-a', null);
    expect(memoryConnector.getChangeStoreStats()).toEqual([{tenant: 'tn', docId: 'doc-b', count: 1, chars: 0}]);
  });
});

describe('taskqueueMemory.getQueueStats', () => {
  afterEach(() => {
    InprocTaskQueue._resetBackendForTests();
  });

  test('counts added, started and completed tasks and tracks the longest wait and execution', async () => {
    InprocTaskQueue._resetBackendForTests();
    InprocTaskQueue.getQueueStats(true);
    const queue = new InprocTaskQueue();
    await queue.initPromise(true, true, true, false, false, false);
    const acks = [];
    queue.on('task', (content, ack) => acks.push(ack));

    await queue.addTask({a: 1}, 0);
    await queue.addTask({a: 2}, 0);
    await new Promise(resolve => setTimeout(resolve, 30));

    let snap = InprocTaskQueue.getQueueStats(false);
    expect(snap.added).toBe(2);
    expect(snap.started).toBe(1);
    expect(snap.queued).toBe(1);
    expect(snap.inFlight).toBe(1);
    expect(snap.completed).toBe(0);
    // the second task has been waiting since it was added
    expect(snap.maxWaitMs).toBeGreaterThanOrEqual(0);

    acks[0]();
    await new Promise(resolve => setTimeout(resolve, 30));
    snap = InprocTaskQueue.getQueueStats(false);
    expect(snap.completed).toBe(1);
    expect(snap.started).toBe(2);
    expect(snap.queued).toBe(0);

    acks[1]();
    snap = InprocTaskQueue.getQueueStats(true);
    expect(snap.completed).toBe(2);
    expect(InprocTaskQueue.getQueueStats(false)).toMatchObject({added: 0, started: 0, completed: 0, maxWaitMs: 0, maxExecMs: 0});
    await queue.close();
  });

  test('a task that is still waiting contributes its age to maxWaitMs', async () => {
    InprocTaskQueue._resetBackendForTests();
    const queue = new InprocTaskQueue();
    // no receiver is registered, so the task stays queued
    await queue.addTask({a: 1}, 0);
    await new Promise(resolve => setTimeout(resolve, 25));
    const snap = InprocTaskQueue.getQueueStats(false);
    expect(snap.queued).toBe(1);
    expect(snap.maxWaitMs).toBeGreaterThanOrEqual(20);
  });
});

describe('rspMemoryStats pure helpers', () => {
  test('percentile uses the nearest rank', () => {
    expect(rspMemoryStats.percentile([], 50)).toBe(0);
    expect(rspMemoryStats.percentile([5], 99)).toBe(5);
    const v = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(rspMemoryStats.percentile(v, 50)).toBe(5);
    expect(rspMemoryStats.percentile(v, 90)).toBe(9);
    expect(rspMemoryStats.percentile(v, 99)).toBe(10);
  });

  test('summarizeChanges: totals, percentiles, top documents and documents without an editor', () => {
    const docs = [
      {docId: 'a', count: 1, chars: 100},
      {docId: 'b', count: 2, chars: 300},
      {docId: 'c', count: 3, chars: 200},
      {docId: 'd', count: 4, chars: 400}
    ];
    const res = rspMemoryStats.summarizeChanges(docs, 2, new Set(['a', 'c']));
    expect(res.docs).toBe(4);
    expect(res.count).toBe(10);
    expect(res.chars).toBe(1000);
    expect(res.docChars).toEqual({p50: 200, p90: 400, p99: 400, max: 400});
    expect(res.top).toEqual([
      {key: 'd', count: 4, chars: 400},
      {key: 'b', count: 2, chars: 300}
    ]);
    expect(res.noEditorDocs).toBe(2);
    expect(res.noEditorChars).toBe(700);
    // only document keys are reported
    expect(JSON.stringify(res)).not.toMatch(/user/i);
  });

  test('summarizeChanges with nothing and with topDocs 0', () => {
    expect(rspMemoryStats.summarizeChanges([], 3, new Set())).toEqual({
      docs: 0,
      count: 0,
      chars: 0,
      docChars: {p50: 0, p90: 0, p99: 0, max: 0},
      top: [],
      noEditorDocs: 0,
      noEditorChars: 0
    });
    expect(rspMemoryStats.summarizeChanges([{docId: 'a', count: 1, chars: 5}], 0, new Set()).top).toEqual([]);
  });

  test('summarizeConnections uses the memory guard rule for editing connections', () => {
    const conns = [
      {docId: 'a', user: {view: false}},
      {docId: 'a', user: {view: false}},
      {docId: 'b', user: {view: true}},
      {docId: 'c', user: {view: false}, isCloseCoAuthoring: true},
      {docId: 'd'},
      null
    ];
    const res = rspMemoryStats.summarizeConnections(conns);
    expect(res.editing).toBe(2);
    expect(res.viewing).toBe(2);
    expect([...res.editableDocIds]).toEqual(['a']);
    expect(rspMemoryStats.summarizeConnections(undefined)).toMatchObject({editing: 0, viewing: 0});
  });

  test('readHeapSettingFromEnv returns null for missing variables', () => {
    expect(rspMemoryStats.readHeapSettingFromEnv({})).toEqual({settingMB: null, source: null, runtimeValue: null, machineMemMB: null});
    expect(
      rspMemoryStats.readHeapSettingFromEnv({
        RSP_HEAP_SETTING_MB: '3584',
        RSP_HEAP_SOURCE: 'runtime',
        RSP_HEAP_RUNTIME_VALUE: '3584',
        RSP_MACHINE_MEM_MB: '8192'
      })
    ).toEqual({settingMB: 3584, source: 'runtime', runtimeValue: 3584, machineMemMB: 8192});
    expect(rspMemoryStats.readHeapSettingFromEnv({RSP_HEAP_SETTING_MB: 'x', RSP_HEAP_SOURCE: 'clamped', RSP_HEAP_RUNTIME_VALUE: 'abc'})).toEqual({
      settingMB: null,
      source: 'clamped',
      runtimeValue: 'abc',
      machineMemMB: null
    });
  });

  test('normalizeStatsConfig: defaults, pause, clamps', () => {
    expect(rspMemoryStats.normalizeStatsConfig(300, 3)).toEqual({intervalSeconds: 300, topDocs: 3});
    expect(rspMemoryStats.normalizeStatsConfig(0, 3).intervalSeconds).toBe(0);
    expect(rspMemoryStats.normalizeStatsConfig(-5, 3).intervalSeconds).toBe(300);
    expect(rspMemoryStats.normalizeStatsConfig('abc', 3).intervalSeconds).toBe(300);
    expect(rspMemoryStats.normalizeStatsConfig(1, 3).intervalSeconds).toBe(10);
    expect(rspMemoryStats.normalizeStatsConfig(60, 99).topDocs).toBe(10);
    expect(rspMemoryStats.normalizeStatsConfig(60, -2).topDocs).toBe(0);
    expect(rspMemoryStats.normalizeStatsConfig(60, 'x').topDocs).toBe(3);
    expect(rspMemoryStats.normalizeStatsConfig(60, 2.9).topDocs).toBe(2);
  });

  test('GcTracker splits major, minor and other collections and resets on drain', () => {
    const gc = new rspMemoryStats.GcTracker();
    gc.record(perfConstants.NODE_PERFORMANCE_GC_MAJOR, 40.4, 500 * MB, 1000);
    gc.record(perfConstants.NODE_PERFORMANCE_GC_MAJOR, 10, 450 * MB, 2000);
    gc.record(perfConstants.NODE_PERFORMANCE_GC_MINOR, 2);
    gc.record(perfConstants.NODE_PERFORMANCE_GC_MINOR, 3);
    gc.record(perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL, 1);
    expect(gc.heapUsedAfterMajorGc).toBe(450 * MB);
    expect(gc.heapAfterMajorGcAtMs).toBe(2000);
    expect(gc.drain()).toEqual({
      major: {count: 2, totalMs: 50, maxMs: 40},
      minor: {count: 2, totalMs: 5, maxMs: 3},
      other: {count: 1, totalMs: 1, maxMs: 1}
    });
    expect(gc.drain().major).toEqual({count: 0, totalMs: 0, maxMs: 0});
    // the last heap value after a major collection survives the period reset
    expect(gc.heapUsedAfterMajorGc).toBe(450 * MB);
  });

  test('fitJson keeps the line under the log limit by dropping the top document list', () => {
    const top = Array.from({length: 10}, (_v, i) => ({key: `k${i}_${'x'.repeat(2000)}`, count: 1, chars: 1}));
    const obj = {a: 1, changes: {top}};
    const text = rspMemoryStats.fitJson(obj);
    expect(text.length + 'rsp memory stats'.length + 2).toBeLessThanOrEqual(10000);
    expect(JSON.parse(text).changes.top.length).toBeLessThan(10);
    const small = {a: 1, changes: {top: [{key: 'k', count: 1, chars: 1}]}};
    expect(JSON.parse(rspMemoryStats.fitJson(small)).changes.top).toHaveLength(1);
  });
});

describe('rspMemoryStats.collectStats and run', () => {
  function createCtx(cfg) {
    return {
      getCfg(key, fallback) {
        return utils.getImpl(cfg, key) ?? fallback;
      },
      logger: {trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn()}
    };
  }

  beforeEach(() => {
    rspExtensions._resetForTests();
    memoryConnector._resetForTests();
    InprocTaskQueue._resetBackendForTests();
    jest.spyOn(runtimeConfigManager, 'getConfig').mockResolvedValue({});
  });

  afterEach(() => {
    rspMemoryStats.stop();
    jest.restoreAllMocks();
  });

  test('collects every field group in one object that serializes under the limit', async () => {
    const t = new Date();
    await memoryConnector.insertChangesPromise({tenant: 'tn'}, [{change: 'abcd', time: t}], 'doc-a', 0, user);
    await memoryConnector.insertChangesPromise({tenant: 'tn'}, [{change: 'x', time: t}], 'doc-b', 0, user);
    rspExtensions.recordRejection('capacity');

    const runtimeCfg = {services: {CoAuthoring: {editor: {maxChangesSize: '40MB'}}}, rspExtensions: {memoryGuard: {minDocumentBudget: '10MB'}}};
    runtimeConfigManager.getConfig.mockResolvedValue(runtimeCfg);
    const ctx = createCtx(runtimeCfg);
    const stats = await rspMemoryStats.collectStats(ctx, 3);

    expect(Object.keys(stats).sort()).toEqual(
      [
        'v',
        'periodSeconds',
        'startTime',
        'uptimeSeconds',
        'heap',
        'connections',
        'guard',
        'rejections',
        'changes',
        'gc',
        'eventLoop',
        'conversion',
        'elapsedMs'
      ].sort()
    );
    expect(stats.heap.limitMB).toBeGreaterThan(0);
    expect(Object.keys(stats.heap.setting).sort()).toEqual(['machineMemMB', 'runtimeValue', 'settingMB', 'source']);
    expect(stats.guard).toMatchObject({
      budgetMB: 10,
      configured: true,
      retained: false,
      maxChangesSizeMB: 40,
      divisor: 4,
      minBudgetMB: 10,
      baseReserveMB: 256
    });
    expect(stats.guard.docLimit).toBeGreaterThan(0);
    expect(stats.rejections).toEqual({capacity: 1, heap_pressure: 0});
    expect(stats.changes).toMatchObject({docs: 2, count: 2, chars: 5, noEditorDocs: 2, noEditorChars: 5});
    expect(stats.changes.top[0]).toEqual({key: 'doc-a', count: 1, chars: 4});
    expect(stats.connections.editableDocs).toBe(0);
    expect(stats.conversion).toMatchObject({tasks: 0, queued: 0});
    expect(stats.gc).toHaveProperty('major');
    expect(stats.eventLoop.p99Ms).toBeGreaterThanOrEqual(0);
    expect(stats.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(stats).length).toBeLessThan(10000);
    // the counters belong to one period: the rejections were drained
    expect(rspExtensions.drainRejections()).toEqual({capacity: 0, heap_pressure: 0});
  });

  test('runOnce reads the config through a fresh context and logs one warn line with the fixed prefix', async () => {
    const initTenantCache = jest.fn().mockResolvedValue();
    const cfg = {rspExtensions: {memoryStats: {intervalSeconds: 120, topDocs: 1}}};
    const ctx = createCtx(cfg);
    ctx.initTenantCache = initTenantCache;

    const delay = await rspMemoryStats._runOnce(() => ctx);
    expect(initTenantCache).toHaveBeenCalledTimes(1);
    expect(delay).toBe(120000);
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
    const [format, prefix, json] = ctx.logger.warn.mock.calls[0];
    expect(format).toBe('%s: %s');
    expect(prefix).toBe('rsp memory stats');
    expect(JSON.parse(json).v).toBe(1);
  });

  test('runOnce with interval 0 pauses output and asks to be called again in 60 seconds', async () => {
    const ctx = createCtx({rspExtensions: {memoryStats: {intervalSeconds: 0}}});
    ctx.initTenantCache = jest.fn().mockResolvedValue();

    // observers are created lazily by the first collection; a paused run needs them too
    await rspMemoryStats.collectStats(createCtx({}), 0);
    expect(await rspMemoryStats._runOnce(() => ctx)).toBe(60000);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});
