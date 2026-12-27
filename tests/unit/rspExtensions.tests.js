/*
 * Added by ReSource Pro, 2026-12: tests for DocService/sources/rspExtensions.js and for the memory guard rejection log in DocsCoServer.
 * Licensed under the GNU Affero General Public License v3 (SPDX-License-Identifier: AGPL-3.0-only), like the original Program.
 */

'use strict';

const {describe, beforeEach, afterEach, test, expect, jest} = require('@jest/globals');
const path = require('path');

process.env.NODE_CONFIG_DIR = process.env.NODE_CONFIG_DIR || path.join(__dirname, '..', '..', 'Common', 'config');

const utils = require('../../Common/sources/utils');
const runtimeConfigManager = require('../../Common/sources/runtimeConfigManager');
const runtimeProfile = require('../../Common/sources/runtime/profile');
const memoryGuard = require('../../Common/sources/runtime/memoryGuard');
const rspExtensions = require('../../DocService/sources/rspExtensions');
const docsCoServer = require('../../DocService/sources/DocsCoServer');

const MB = 1024 * 1024;

function createCtx(cfg) {
  return {
    getCfg(key, fallback) {
      return utils.getImpl(cfg, key) ?? fallback;
    },
    logger: {trace: jest.fn(), debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn()}
  };
}

describe('rspExtensions.parseParam', () => {
  test('missing values stay undefined', () => {
    expect(rspExtensions.parseParam(undefined, 'bytes')).toBeUndefined();
    expect(rspExtensions.parseParam(null, 'number')).toBeUndefined();
  });

  test('numbers pass through, strings are parsed by kind', () => {
    expect(rspExtensions.parseParam(8, 'number')).toBe(8);
    expect(rspExtensions.parseParam('8', 'number')).toBe(8);
    expect(rspExtensions.parseParam(10 * MB, 'bytes')).toBe(10 * MB);
    expect(rspExtensions.parseParam('10MB', 'bytes')).toBe(10 * MB);
    expect(rspExtensions.parseParam('5.75MB', 'bytes')).toBe(Math.floor(5.75 * MB));
    expect(rspExtensions.parseParam('1GB', 'bytes')).toBe(1024 * MB);
  });

  test('unparseable values become NaN so the policy validation reports them', () => {
    expect(rspExtensions.parseParam('abc', 'bytes')).toBeNaN();
    expect(rspExtensions.parseParam('abc', 'number')).toBeNaN();
    expect(rspExtensions.parseParam('', 'bytes')).toBeNaN();
    expect(rspExtensions.parseParam({}, 'bytes')).toBeNaN();
    expect(rspExtensions.parseParam(true, 'number')).toBeNaN();
  });
});

describe('rspExtensions.parseMemoryGuardBlock', () => {
  test('a missing block is not configured and gives the official policy', () => {
    const res = rspExtensions.parseMemoryGuardBlock(undefined);
    expect(res.configured).toBe(false);
    expect(res.invalid).toEqual([]);
    expect(res.policy).toEqual(memoryGuard.resolvePolicy({}).policy);
  });

  test('non-object blocks are not configured', () => {
    expect(rspExtensions.parseMemoryGuardBlock('x').configured).toBe(false);
    expect(rspExtensions.parseMemoryGuardBlock([]).configured).toBe(false);
    expect(rspExtensions.parseMemoryGuardBlock(null).configured).toBe(false);
  });

  test('string sizes are converted to bytes and keep runtime.json names in the invalid list', () => {
    const res = rspExtensions.parseMemoryGuardBlock({
      minDocumentBudget: '10MB',
      baseReserve: '512MB',
      budgetDivisor: 5,
      heapCapacityRatio: 2,
      heapPressureRatio: 'x'
    });
    expect(res.configured).toBe(true);
    expect(res.policy.minDocumentBudgetBytes).toBe(10 * MB);
    expect(res.policy.baseReserveBytes).toBe(512 * MB);
    expect(res.policy.budgetDivisor).toBe(5);
    expect(res.policy.heapCapacityRatio).toBe(1);
    expect(res.policy.heapPressureRatio).toBe(0.9);
    expect(res.invalid).toEqual([
      {name: 'heapCapacityRatio', raw: 2},
      {name: 'heapPressureRatio', raw: 'x'}
    ]);
  });

  test('an unparseable size is reported with its original text', () => {
    const res = rspExtensions.parseMemoryGuardBlock({minDocumentBudget: 'ten megabytes', baseReserve: '100GB'});
    expect(res.policy.minDocumentBudgetBytes).toBe(20 * MB);
    expect(res.policy.baseReserveBytes).toBe(256 * MB);
    expect(res.invalid).toEqual([
      {name: 'minDocumentBudget', raw: 'ten megabytes'},
      {name: 'baseReserve', raw: '100GB'}
    ]);
  });
});

describe('rspExtensions.readMaxChangesSizeBytes', () => {
  test('uses the context value when present and the default config otherwise', () => {
    expect(rspExtensions.readMaxChangesSizeBytes(createCtx({services: {CoAuthoring: {editor: {maxChangesSize: '40MB'}}}}))).toBe(40 * MB);
    expect(rspExtensions.readMaxChangesSizeBytes(createCtx({}))).toBe(150 * MB);
  });
});

describe('rspExtensions.resolveGuardSettings', () => {
  let getConfigSpy;

  beforeEach(() => {
    rspExtensions._resetForTests();
    getConfigSpy = jest.spyOn(runtimeConfigManager, 'getConfig');
    jest.spyOn(memoryGuard, 'getHeapStatsSafe').mockReturnValue({heap_size_limit: 3632 * MB, used_heap_size: 0});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // runtime.json content as returned by runtimeConfigManager.getConfig; the context always sees the official defaults here
  const cfgWith = (block, maxChangesSize = '40MB') => ({rspExtensions: {memoryGuard: block}, services: {CoAuthoring: {editor: {maxChangesSize}}}});

  test('not configured: official policy, no warning', async () => {
    getConfigSpy.mockResolvedValue({});
    const ctx = createCtx({});
    const res = await rspExtensions.resolveGuardSettings(ctx);
    expect(res.configured).toBe(false);
    expect(res.retained).toBe(false);
    expect(res.maxChangesSizeBytes).toBe(150 * MB);
    expect(res.policy).toEqual(memoryGuard.resolvePolicy({}).policy);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  test('configured: policy parsed from the object getConfig returned, not from the context', async () => {
    getConfigSpy.mockResolvedValue(cfgWith({minDocumentBudget: '10MB'}));
    // the context holds the official defaults, as after an earlier failed read
    const ctx = createCtx({});
    const res = await rspExtensions.resolveGuardSettings(ctx);
    expect(res.configured).toBe(true);
    expect(res.retained).toBe(false);
    expect(res.policy.minDocumentBudgetBytes).toBe(10 * MB);
    expect(res.maxChangesSizeBytes).toBe(40 * MB);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  test('an invalid value is warned once per name and value', async () => {
    getConfigSpy.mockResolvedValue(cfgWith({budgetDivisor: 0}));
    const ctx = createCtx({});
    await rspExtensions.resolveGuardSettings(ctx);
    await rspExtensions.resolveGuardSettings(ctx);
    await rspExtensions.resolveGuardSettings(ctx);
    const invalidWarns = ctx.logger.warn.mock.calls.filter(c => String(c[0]).includes('invalid'));
    expect(invalidWarns).toHaveLength(1);
    expect(invalidWarns[0].slice(1)).toEqual(['rspExtensions.memoryGuard', 'budgetDivisor', '0']);

    getConfigSpy.mockResolvedValue(cfgWith({budgetDivisor: -3}));
    const ctx2 = createCtx({});
    await rspExtensions.resolveGuardSettings(ctx2);
    expect(ctx2.logger.warn.mock.calls.filter(c => String(c[0]).includes('invalid'))).toHaveLength(1);
  });

  test('a limit lower than the official one is warned once per value', async () => {
    // baseReserve 4GB is a valid value but exceeds the 3632MB heap, so the limit becomes 0
    getConfigSpy.mockResolvedValue(cfgWith({baseReserve: '4GB'}));
    const ctx = createCtx({});
    await rspExtensions.resolveGuardSettings(ctx);
    await rspExtensions.resolveGuardSettings(ctx);
    const warns = ctx.logger.warn.mock.calls.filter(c => String(c[0]).includes('lower than'));
    expect(warns).toHaveLength(1);
    expect(warns[0][2]).toBe(0);
    expect(warns[0][3]).toBe(168);
  });

  test('maxChangesSize 0 with the block configured is warned once', async () => {
    getConfigSpy.mockResolvedValue(cfgWith({minDocumentBudget: '10MB'}, 0));
    const ctx = createCtx({});
    await rspExtensions.resolveGuardSettings(ctx);
    await rspExtensions.resolveGuardSettings(ctx);
    expect(ctx.logger.warn.mock.calls.filter(c => String(c[0]).includes('maxChangesSize is 0'))).toHaveLength(1);
  });

  test('maxChangesSize 0 without the block is not warned', async () => {
    getConfigSpy.mockResolvedValue({services: {CoAuthoring: {editor: {maxChangesSize: 0}}}});
    const ctx = createCtx({});
    const res = await rspExtensions.resolveGuardSettings(ctx);
    expect(res.maxChangesSizeBytes).toBe(0);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });

  test('when runtime.json cannot be read the last valid parameters and maxChangesSize are reused', async () => {
    getConfigSpy.mockResolvedValueOnce(cfgWith({minDocumentBudget: '10MB'}));
    const good = await rspExtensions.resolveGuardSettings(createCtx({}));
    expect(good.retained).toBe(false);

    // the failed read leaves the context with defaults only
    getConfigSpy.mockResolvedValue(null);
    const ctx = createCtx({});
    const res = await rspExtensions.resolveGuardSettings(ctx);
    expect(res.retained).toBe(true);
    expect(res.configured).toBe(true);
    expect(res.policy.minDocumentBudgetBytes).toBe(10 * MB);
    expect(res.maxChangesSizeBytes).toBe(40 * MB);
    expect(memoryGuard.computeDocumentBudget(res.maxChangesSizeBytes, res.policy)).toBe(10 * MB);
    expect(memoryGuard.computeEffectiveDocLimit(3632 * MB, 10 * MB, res.policy)).toBe(337);

    // one warning per failure episode
    await rspExtensions.resolveGuardSettings(ctx);
    expect(ctx.logger.warn.mock.calls.filter(c => String(c[0]).includes('could not be read'))).toHaveLength(1);
  });

  test('after a failure the next successful read takes over and a later failure warns again', async () => {
    getConfigSpy.mockResolvedValueOnce(cfgWith({minDocumentBudget: '10MB'}));
    await rspExtensions.resolveGuardSettings(createCtx({}));
    getConfigSpy.mockResolvedValueOnce(null);
    const failCtx = createCtx({});
    await rspExtensions.resolveGuardSettings(failCtx);

    getConfigSpy.mockResolvedValueOnce(cfgWith({minDocumentBudget: '12MB'}, '48MB'));
    const recovered = await rspExtensions.resolveGuardSettings(createCtx({}));
    expect(recovered.retained).toBe(false);
    expect(recovered.policy.minDocumentBudgetBytes).toBe(12 * MB);

    getConfigSpy.mockResolvedValueOnce(null);
    const res = await rspExtensions.resolveGuardSettings(failCtx);
    expect(res.policy.minDocumentBudgetBytes).toBe(12 * MB);
    expect(res.maxChangesSizeBytes).toBe(48 * MB);
    expect(failCtx.logger.warn.mock.calls.filter(c => String(c[0]).includes('could not be read'))).toHaveLength(2);
  });

  test('a file that was read but has no rspExtensions restores the official parameters and updates the remembered settings', async () => {
    getConfigSpy.mockResolvedValueOnce(cfgWith({minDocumentBudget: '10MB'}));
    await rspExtensions.resolveGuardSettings(createCtx({}));

    getConfigSpy.mockResolvedValueOnce({});
    const res = await rspExtensions.resolveGuardSettings(createCtx({}));
    expect(res.retained).toBe(false);
    expect(res.configured).toBe(false);
    expect(res.policy.minDocumentBudgetBytes).toBe(20 * MB);
    expect(res.maxChangesSizeBytes).toBe(150 * MB);

    // the official settings are now the last good ones
    getConfigSpy.mockResolvedValueOnce(null);
    const kept = await rspExtensions.resolveGuardSettings(createCtx({}));
    expect(kept.retained).toBe(true);
    expect(kept.configured).toBe(false);
    expect(kept.policy.minDocumentBudgetBytes).toBe(20 * MB);
  });

  test('a failed read with nothing remembered yields the official settings from the context', async () => {
    getConfigSpy.mockResolvedValue(null);
    const ctx = createCtx({});
    const res = await rspExtensions.resolveGuardSettings(ctx);
    expect(res.retained).toBe(false);
    expect(res.configured).toBe(false);
    expect(res.maxChangesSizeBytes).toBe(150 * MB);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});

describe('rspExtensions rejection counters and log suffix', () => {
  beforeEach(() => {
    rspExtensions._resetForTests();
  });

  test('counts per reason and resets on drain; unknown reasons are ignored', () => {
    rspExtensions.recordRejection('capacity');
    rspExtensions.recordRejection('capacity');
    rspExtensions.recordRejection('heap_pressure');
    rspExtensions.recordRejection('ok');
    rspExtensions.recordRejection('__proto__');
    expect(rspExtensions.drainRejections()).toEqual({capacity: 2, heap_pressure: 1});
    expect(rspExtensions.drainRejections()).toEqual({capacity: 0, heap_pressure: 0});
  });

  test('formats the divisor and the floor', () => {
    expect(rspExtensions.formatPolicySuffix({budgetDivisor: 4, minDocumentBudgetBytes: 10 * MB})).toBe(
      '; rsp policy: divisor = 4, minDocumentBudgetMB = 10'
    );
    expect(rspExtensions.formatPolicySuffix({budgetDivisor: 4, minDocumentBudgetBytes: Math.floor(5.75 * MB)})).toBe(
      '; rsp policy: divisor = 4, minDocumentBudgetMB = 5.75'
    );
  });
});

describe('DocsCoServer community memory guard rejection log', () => {
  const OFFICIAL_LOG =
    'auth: forced view mode by community memory guard; reason = %s; docs = %d/%d; docBudgetMB = %s = max(maxChangesSize=%dMB/4, 20MB); heapMB = %d/%d%s';

  beforeEach(() => {
    rspExtensions._resetForTests();
    jest.spyOn(runtimeProfile, 'isMemoryRuntime').mockReturnValue(true);
    jest.spyOn(memoryGuard, 'getHeapStatsSafe').mockReturnValue({heap_size_limit: 256 * MB, used_heap_size: 100 * MB});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function newConn() {
    return {docId: 'doc-1', user: {view: false}};
  }

  test('without a configuration the message text is the original one and the suffix is empty', () => {
    const ctx = createCtx({});
    const conn = newConn();
    docsCoServer.applyCommunityMemoryAdmission(ctx, conn, false, {
      policy: memoryGuard.resolvePolicy({}).policy,
      maxChangesSizeBytes: 150 * MB,
      configured: false,
      retained: false
    });
    expect(conn.user.view).toBe(true);
    expect(ctx.logger.warn).toHaveBeenCalledTimes(1);
    const args = ctx.logger.warn.mock.calls[0];
    // the original text up to the heapMB part is parsed by the log pull script and must not change
    expect(args[0].slice(0, -2)).toBe(OFFICIAL_LOG.slice(0, -2));
    expect(args.slice(1)).toEqual(['capacity', 0, 0, '37.50', 150, 100, 256, '']);
  });

  test('without settings at all (guard not resolved) the log is the original one as well', () => {
    const ctx = createCtx({});
    docsCoServer.applyCommunityMemoryAdmission(ctx, newConn(), false, null);
    expect(ctx.logger.warn.mock.calls[0].slice(1)).toEqual(['capacity', 0, 0, '37.50', 150, 100, 256, '']);
  });

  test('with a configuration the actual divisor and floor are appended', () => {
    const ctx = createCtx({});
    const settings = {
      policy: memoryGuard.resolvePolicy({minDocumentBudgetBytes: 10 * MB}).policy,
      maxChangesSizeBytes: 40 * MB,
      configured: true,
      retained: false
    };
    docsCoServer.applyCommunityMemoryAdmission(ctx, newConn(), false, settings);
    const args = ctx.logger.warn.mock.calls[0];
    expect(args.slice(1)).toEqual(['capacity', 0, 0, '10.00', 40, 100, 256, '; rsp policy: divisor = 4, minDocumentBudgetMB = 10']);
    expect(rspExtensions.drainRejections()).toEqual({capacity: 1, heap_pressure: 0});
  });

  test('an allowed admission logs nothing and counts nothing', () => {
    memoryGuard.getHeapStatsSafe.mockReturnValue({heap_size_limit: 4144 * MB, used_heap_size: 100 * MB});
    const ctx = createCtx({});
    const conn = newConn();
    docsCoServer.applyCommunityMemoryAdmission(ctx, conn, false, null);
    expect(conn.user.view).toBe(false);
    expect(ctx.logger.warn).not.toHaveBeenCalled();
    expect(rspExtensions.drainRejections()).toEqual({capacity: 0, heap_pressure: 0});
  });

  test('resolveMemoryGuardSettings returns null outside the memory runtime', async () => {
    runtimeProfile.isMemoryRuntime.mockReturnValue(false);
    expect(await docsCoServer.resolveMemoryGuardSettings(createCtx({}))).toBeNull();
  });

  test('resolveMemoryGuardSettings falls back to null when the extension throws', async () => {
    jest.spyOn(runtimeConfigManager, 'getConfig').mockRejectedValue(new Error('boom'));
    const ctx = createCtx({});
    expect(await docsCoServer.resolveMemoryGuardSettings(ctx)).toBeNull();
    expect(ctx.logger.error).toHaveBeenCalledTimes(1);
  });
});
