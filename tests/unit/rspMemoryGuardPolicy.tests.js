/*
 * Added by ReSource Pro, 2026-12: tests for memoryGuard.resolvePolicy and the optional policy parameter.
 * Licensed under the GNU Affero General Public License v3 (SPDX-License-Identifier: AGPL-3.0-only), like the original Program.
 */

'use strict';

const {describe, test, expect} = require('@jest/globals');
const path = require('path');

process.env.NODE_CONFIG_DIR = process.env.NODE_CONFIG_DIR || path.join(__dirname, '..', '..', 'Common', 'config');

const memoryGuard = require('../../Common/sources/runtime/memoryGuard');

const MB = 1024 * 1024;
const GB = 1024 * MB;

const OFFICIAL = {
  budgetDivisor: 4,
  minDocumentBudgetBytes: 20 * MB,
  baseReserveBytes: 256 * MB,
  heapCapacityRatio: 1.0,
  heapPressureRatio: 0.9
};

describe('memoryGuard.resolvePolicy defaults', () => {
  test('no input, null input and an empty object all give the official policy without invalid items', () => {
    for (const raw of [undefined, null, {}, 'text', 5]) {
      const {policy, invalid} = memoryGuard.resolvePolicy(raw);
      expect(policy).toEqual(OFFICIAL);
      expect(invalid).toEqual([]);
    }
  });

  test('null and undefined fields are treated as missing, not invalid', () => {
    const {policy, invalid} = memoryGuard.resolvePolicy({budgetDivisor: null, minDocumentBudgetBytes: undefined});
    expect(policy).toEqual(OFFICIAL);
    expect(invalid).toEqual([]);
  });

  test('valid values are taken over field by field', () => {
    const raw = {budgetDivisor: 8, minDocumentBudgetBytes: 10 * MB, baseReserveBytes: 512 * MB, heapCapacityRatio: 0.8, heapPressureRatio: 0.95};
    const {policy, invalid} = memoryGuard.resolvePolicy(raw);
    expect(policy).toEqual(raw);
    expect(invalid).toEqual([]);
  });

  test('unknown fields are ignored', () => {
    const {policy} = memoryGuard.resolvePolicy({enabled: false, hardCap: 1});
    expect(policy).toEqual(OFFICIAL);
    expect(Object.keys(policy).sort()).toEqual(Object.keys(OFFICIAL).sort());
  });
});

describe('memoryGuard.resolvePolicy boundaries', () => {
  const cases = [
    // [field, valid values, invalid values]
    ['budgetDivisor', [1, 4, 1000000], [0.99, 0, -1, Infinity]],
    ['minDocumentBudgetBytes', [1 * MB, 20 * MB, 1 * GB], [1 * MB - 1, 0, 1 * GB + 1]],
    ['baseReserveBytes', [0, 256 * MB, 4 * GB], [-1, 4 * GB + 1]],
    ['heapCapacityRatio', [0.01, 1], [0, -0.5, 1.01]],
    ['heapPressureRatio', [0.01, 0.9, 1], [0, -0.5, 1.01]]
  ];

  for (const [field, validValues, invalidValues] of cases) {
    test(`${field}: bounds accepted`, () => {
      for (const value of validValues) {
        const {policy, invalid} = memoryGuard.resolvePolicy({[field]: value});
        expect(policy[field]).toBe(value);
        expect(invalid).toEqual([]);
      }
    });

    test(`${field}: out-of-range values fall back to the official value and are reported`, () => {
      for (const value of invalidValues) {
        const {policy, invalid} = memoryGuard.resolvePolicy({[field]: value});
        expect(policy[field]).toBe(OFFICIAL[field]);
        expect(invalid).toEqual([{name: field, value}]);
      }
    });

    test(`${field}: non-numeric values fall back and are reported`, () => {
      for (const value of [NaN, '10', true, {}, []]) {
        const {policy, invalid} = memoryGuard.resolvePolicy({[field]: value});
        expect(policy[field]).toBe(OFFICIAL[field]);
        expect(invalid).toHaveLength(1);
        expect(invalid[0].name).toBe(field);
      }
    });
  }

  test('an invalid field does not affect the valid ones', () => {
    const {policy, invalid} = memoryGuard.resolvePolicy({budgetDivisor: 0, minDocumentBudgetBytes: 10 * MB, baseReserveBytes: 5 * GB});
    expect(policy.budgetDivisor).toBe(4);
    expect(policy.minDocumentBudgetBytes).toBe(10 * MB);
    expect(policy.baseReserveBytes).toBe(256 * MB);
    expect(invalid.map(i => i.name)).toEqual(['budgetDivisor', 'baseReserveBytes']);
  });
});

describe('memoryGuard with a policy', () => {
  test('P1v3 values: heap 3632MB, maxChangesSize 40MB, floor 10MB gives a limit of 337', () => {
    const {policy} = memoryGuard.resolvePolicy({minDocumentBudgetBytes: 10 * MB});
    const budget = memoryGuard.computeDocumentBudget(40 * MB, policy);
    expect(budget).toBe(10 * MB);
    expect(memoryGuard.computeEffectiveDocLimit(3632 * MB, budget, policy)).toBe(337);
  });

  test('P2v3 values: heap 11824MB, maxChangesSize 23MB, floor 5.75MB gives a limit of 2011', () => {
    const {policy} = memoryGuard.resolvePolicy({minDocumentBudgetBytes: Math.floor(5.75 * MB)});
    const budget = memoryGuard.computeDocumentBudget(23 * MB, policy);
    expect(budget).toBe(Math.floor(5.75 * MB));
    expect(memoryGuard.computeEffectiveDocLimit(11824 * MB, budget, policy)).toBe(2011);
  });

  test('without a policy the official values apply: 194 for the 20MB floor, 103 for 150MB', () => {
    const heap = 4144 * MB;
    expect(memoryGuard.computeEffectiveDocLimit(heap, memoryGuard.computeDocumentBudget(40 * MB))).toBe(194);
    expect(memoryGuard.computeEffectiveDocLimit(heap, memoryGuard.computeDocumentBudget(150 * MB))).toBe(103);
  });

  test('an explicit official policy equals no policy', () => {
    const {policy} = memoryGuard.resolvePolicy({});
    for (const maxChanges of [0, 10 * MB, 40 * MB, 150 * MB, 1 * GB]) {
      const b = memoryGuard.computeDocumentBudget(maxChanges);
      expect(memoryGuard.computeDocumentBudget(maxChanges, policy)).toBe(b);
      expect(memoryGuard.computeEffectiveDocLimit(4144 * MB, b, policy)).toBe(memoryGuard.computeEffectiveDocLimit(4144 * MB, b));
    }
  });

  test('budgetDivisor changes the derived budget and the floor still applies', () => {
    const {policy} = memoryGuard.resolvePolicy({budgetDivisor: 10});
    expect(memoryGuard.computeDocumentBudget(400 * MB, policy)).toBe(40 * MB);
    expect(memoryGuard.computeDocumentBudget(100 * MB, policy)).toBe(20 * MB);
  });

  test('baseReserve and heapCapacityRatio change the limit', () => {
    const {policy} = memoryGuard.resolvePolicy({baseReserveBytes: 0, heapCapacityRatio: 0.5});
    expect(memoryGuard.computeEffectiveDocLimit(2000 * MB, 20 * MB, policy)).toBe(50);
  });

  test('checkAdmission reads the policy field and reports the policy based budget and limit', () => {
    const {policy} = memoryGuard.resolvePolicy({minDocumentBudgetBytes: 10 * MB});
    const input = {
      heapStats: {heap_size_limit: 3632 * MB, used_heap_size: 100 * MB},
      maxChangesSizeBytes: 40 * MB,
      isMemoryRuntime: true,
      isView: false,
      isLiveViewer: false,
      openEditableDocs: 200,
      isNewEditableDoc: true
    };
    const withPolicy = memoryGuard.checkAdmission({...input, policy});
    expect(withPolicy).toEqual({allowed: true, reason: 'ok', documentBudgetBytes: 10 * MB, effectiveDocLimit: 337});
    // the official parameters give a limit of 168 here, so the same input is refused without the policy
    const official = memoryGuard.checkAdmission(input);
    expect(official.allowed).toBe(false);
    expect(official.reason).toBe('capacity');
    expect(official.effectiveDocLimit).toBe(168);
  });

  test('checkAdmission uses heapPressureRatio from the policy', () => {
    const {policy} = memoryGuard.resolvePolicy({heapPressureRatio: 0.5});
    const input = {
      heapStats: {heap_size_limit: 1 * GB, used_heap_size: 600 * MB},
      maxChangesSizeBytes: 0,
      isMemoryRuntime: true,
      isView: false,
      isLiveViewer: false,
      openEditableDocs: 0,
      isNewEditableDoc: true
    };
    expect(memoryGuard.checkAdmission(input).allowed).toBe(true);
    const verdict = memoryGuard.checkAdmission({...input, policy});
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe('heap_pressure');
  });

  test('the original internal constants are unchanged', () => {
    expect(memoryGuard._internals).toEqual({
      DIVISOR: 4,
      MIN_DOCUMENT_BUDGET_BYTES: 20 * MB,
      BASE_RESERVE_BYTES: 256 * MB,
      HEAP_CAPACITY_RATIO: 1.0,
      HEAP_PRESSURE_RATIO: 0.9
    });
  });
});
