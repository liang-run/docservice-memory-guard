/*
 * Added by ReSource Pro, 2026-12: reads the rspExtensions.memoryGuard block of runtime.json (memory guard parameters)
 * and counts memory guard rejections for the rsp memory stats log.
 * This file is part of a modified version of ONLYOFFICE Document Server and is licensed under the
 * GNU Affero General Public License v3 (SPDX-License-Identifier: AGPL-3.0-only), the same license as the original Program.
 */

'use strict';

const bytes = require('bytes');
const config = require('config');
const utils = require('../../Common/sources/utils');
const memoryGuard = require('../../Common/sources/runtime/memoryGuard');
const runtimeConfigManager = require('../../Common/sources/runtimeConfigManager');

const CFG_MEMORY_GUARD = 'rspExtensions.memoryGuard';
const CFG_MAX_CHANGES_SIZE = 'services.CoAuthoring.editor.maxChangesSize';
const MB = 1024 * 1024;
// bound for the de-duplication sets so a stream of changing values cannot grow them forever
const MAX_WARN_KEYS = 200;

// runtime.json field name -> memoryGuard policy field name; kind says how a raw value is parsed
const PARAM_SPECS = [
  {cfgName: 'budgetDivisor', policyName: 'budgetDivisor', kind: 'number'},
  {cfgName: 'minDocumentBudget', policyName: 'minDocumentBudgetBytes', kind: 'bytes'},
  {cfgName: 'baseReserve', policyName: 'baseReserveBytes', kind: 'bytes'},
  {cfgName: 'heapCapacityRatio', policyName: 'heapCapacityRatio', kind: 'number'},
  {cfgName: 'heapPressureRatio', policyName: 'heapPressureRatio', kind: 'number'}
];

const warnedKeys = new Set();
// last settings obtained from a successful runtime.json read, reused while the file cannot be read
let lastGood = null;
let retainWarned = false;
const rejectionCounts = {capacity: 0, heap_pressure: 0};

function warnOnce(ctx, key, format, ...args) {
  if (warnedKeys.has(key)) {
    return;
  }
  if (warnedKeys.size >= MAX_WARN_KEYS) {
    warnedKeys.clear();
  }
  warnedKeys.add(key);
  ctx.logger.warn(format, ...args);
}

/**
 * Turn a raw runtime.json value into a number for memoryGuard.resolvePolicy.
 * Missing values stay undefined (official value, no warning); anything unparseable becomes NaN (invalid, warning).
 * @param {*} raw value from runtime.json
 * @param {'number'|'bytes'} kind how to parse a string
 * @returns {number|undefined}
 */
function parseParam(raw, kind) {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw === 'number') {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = 'bytes' === kind ? bytes.parse(raw) : Number(raw);
    return typeof parsed === 'number' && !Number.isNaN(parsed) ? parsed : NaN;
  }
  return NaN;
}

/**
 * Pure: turn the rspExtensions.memoryGuard object into a validated policy.
 * @param {object|undefined} rawBlock rspExtensions.memoryGuard from runtime.json
 * @returns {{policy: object, invalid: Array<{name: string, raw: *}>, configured: boolean}}
 */
function parseMemoryGuardBlock(rawBlock) {
  const configured = !!rawBlock && typeof rawBlock === 'object' && !Array.isArray(rawBlock);
  const source = configured ? rawBlock : {};
  const numeric = {};
  for (const spec of PARAM_SPECS) {
    numeric[spec.policyName] = parseParam(source[spec.cfgName], spec.kind);
  }
  const {policy, invalid} = memoryGuard.resolvePolicy(numeric);
  const invalidNamed = invalid.map(item => {
    const spec = PARAM_SPECS.find(s => s.policyName === item.name);
    return {name: spec.cfgName, raw: source[spec.cfgName]};
  });
  return {policy, invalid: invalidNamed, configured};
}

/**
 * Read the editor maxChangesSize in bytes the same way DocsCoServer.getEditorConfig does.
 * @param {operationContext.Context} ctx context with the runtime config loaded
 * @returns {number|null}
 */
function readMaxChangesSizeBytes(ctx) {
  return bytes.parse(ctx.getCfg(CFG_MAX_CHANGES_SIZE, config.get(CFG_MAX_CHANGES_SIZE)));
}

function warnAboutMisconfiguration(ctx, settings) {
  const {policy, maxChangesSizeBytes} = settings;
  const heapLimit = memoryGuard.getHeapStatsSafe().heap_size_limit;
  const officialBudget = memoryGuard.computeDocumentBudget(maxChangesSizeBytes);
  const officialLimit = memoryGuard.computeEffectiveDocLimit(heapLimit, officialBudget);
  const budget = memoryGuard.computeDocumentBudget(maxChangesSizeBytes, policy);
  const limit = memoryGuard.computeEffectiveDocLimit(heapLimit, budget, policy);
  if (limit < officialLimit) {
    warnOnce(
      ctx,
      `lower-limit|${limit}|${officialLimit}|${JSON.stringify(policy)}`,
      'rsp memory guard: %s gives a document limit of %d, lower than %d with the official parameters (heapMB = %d, docBudgetMB = %s); check the values',
      CFG_MEMORY_GUARD,
      limit,
      officialLimit,
      Math.round(heapLimit / MB),
      (budget / MB).toFixed(2)
    );
  }
  if (!(maxChangesSizeBytes > 0)) {
    warnOnce(
      ctx,
      'max-changes-size-zero',
      'rsp memory guard: services.CoAuthoring.editor.maxChangesSize is 0 or invalid while %s is set; 0 means unlimited changes on the client, do not use it',
      CFG_MEMORY_GUARD
    );
  }
}

/**
 * Obtain the guard policy and the maxChangesSize the guard must use.
 *
 * Reads runtime.json state through runtimeConfigManager.getConfig, which returns null when the file could not be read
 * (absent, unmounted or an unstable read) and an object when it was read. The parameters and maxChangesSize come from that
 * same object, never from ctx.getCfg, because the context may have been built from an earlier, different read.
 * Values the object does not override fall back to the base configuration, as the merged context configuration does.
 * When getConfig returns null, the settings from the last successful read are reused, including maxChangesSize.
 * A file that was read but has no rspExtensions block deliberately restores the official parameters.
 *
 * @param {operationContext.Context} ctx operation context (used for logging and as the fallback maxChangesSize source)
 * @returns {Promise<{policy: object, maxChangesSizeBytes: number|null, configured: boolean, retained: boolean}>}
 */
async function resolveGuardSettings(ctx) {
  const runtimeConfig = await runtimeConfigManager.getConfig(ctx);
  if (!runtimeConfig && lastGood) {
    if (!retainWarned) {
      retainWarned = true;
      ctx.logger.warn('rsp memory guard: runtime.json could not be read, keeping the last valid guard parameters');
    }
    return {...lastGood, retained: true};
  }
  retainWarned = false;

  // no read and nothing remembered: the context only sees the official values
  const maxChangesSizeBytes = runtimeConfig
    ? bytes.parse(utils.getImpl(runtimeConfig, CFG_MAX_CHANGES_SIZE) ?? config.get(CFG_MAX_CHANGES_SIZE))
    : readMaxChangesSizeBytes(ctx);
  const rawBlock = runtimeConfig ? utils.getImpl(runtimeConfig, CFG_MEMORY_GUARD) : undefined;
  const {policy, invalid, configured} = parseMemoryGuardBlock(rawBlock);
  for (const item of invalid) {
    warnOnce(
      ctx,
      `invalid|${item.name}|${JSON.stringify(item.raw)}`,
      'rsp memory guard: invalid %s.%s = %s, using the official value',
      CFG_MEMORY_GUARD,
      item.name,
      JSON.stringify(item.raw)
    );
  }
  const settings = {policy, maxChangesSizeBytes, configured};
  if (configured) {
    warnAboutMisconfiguration(ctx, settings);
  }
  // only a real read is remembered, so a failed read never overwrites the last valid settings
  if (runtimeConfig) {
    lastGood = settings;
  }
  return {...settings, retained: false};
}

/**
 * Text appended to the rejection log when rspExtensions.memoryGuard is configured.
 * @param {object} policy resolved policy
 * @returns {string}
 */
function formatPolicySuffix(policy) {
  const minMb = Number((policy.minDocumentBudgetBytes / MB).toFixed(2));
  return `; rsp policy: divisor = ${policy.budgetDivisor}, minDocumentBudgetMB = ${minMb}`;
}

/**
 * Count a guard rejection for the current statistics period.
 * @param {string} reason verdict.reason (capacity or heap_pressure)
 */
function recordRejection(reason) {
  if (Object.hasOwn(rejectionCounts, reason)) {
    rejectionCounts[reason]++;
  }
}

/**
 * Return the rejection counts of the period that just ended and start a new one.
 * @returns {{capacity: number, heap_pressure: number}}
 */
function drainRejections() {
  const snapshot = {...rejectionCounts};
  rejectionCounts.capacity = 0;
  rejectionCounts.heap_pressure = 0;
  return snapshot;
}

function _resetForTests() {
  warnedKeys.clear();
  lastGood = null;
  retainWarned = false;
  rejectionCounts.capacity = 0;
  rejectionCounts.heap_pressure = 0;
}

module.exports = {
  parseParam,
  parseMemoryGuardBlock,
  readMaxChangesSizeBytes,
  resolveGuardSettings,
  formatPolicySuffix,
  recordRejection,
  drainRejections,
  _resetForTests
};
