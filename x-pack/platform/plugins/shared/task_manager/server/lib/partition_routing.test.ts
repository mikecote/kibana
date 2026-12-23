/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import murmurhash from 'murmurhash';
import {
  MAX_PARTITIONS,
  computePartition,
  getKeyShardId,
  getShardCount,
  getShardLimit,
} from './partition_routing';

describe('partition routing', () => {
  describe('getShardCount', () => {
    test.each([
      [1, 1],
      [2, 1],
      [3, 1],
      [4, 2],
      [10, 5],
      [500, 250],
      [512, 256],
      [100000, 256],
    ])('limit %s uses %s shards', (limit, shards) => {
      expect(getShardCount(limit)).toBe(shards);
    });
  });

  describe('computePartition', () => {
    test('spreads tasks without a concurrency key by id', () => {
      expect(computePartition({}, 'abc')).toBe(murmurhash.v3('abc') % MAX_PARTITIONS);
    });

    test('keeps a partition that is already set, including partition 0', () => {
      expect(computePartition({ partition: 0 }, 'abc')).toBe(0);
      expect(computePartition({ partition: 7 }, 'abc')).toBe(7);
    });

    test('keeps a partition that is one of the shards of the key', () => {
      const concurrency = { key: 'space-a', limit: 10 };
      const partition = computePartition({ concurrency }, 'abc');
      expect(computePartition({ concurrency, partition }, 'other-id')).toBe(partition);
    });

    test('moves a keyed task whose partition is outside the shards of its key', () => {
      const concurrency = { key: 'space-a', limit: 2 };
      const shard = computePartition({ concurrency }, 'abc');
      const outside = (shard + 100) % MAX_PARTITIONS;
      expect(getShardLimit(concurrency, outside)).toBeUndefined();
      expect(computePartition({ concurrency, partition: outside }, 'abc')).toBe(shard);
    });

    test('routes every task of a limit-1 key to the same partition', () => {
      const concurrency = { key: 'connector-1', limit: 1 };
      const partitions = new Set(
        Array.from({ length: 200 }, (_, i) => computePartition({ concurrency }, `task-${i}`))
      );
      expect(partitions.size).toBe(1);
    });

    test('spreads a key over exactly its shards, on consecutive distinct partitions', () => {
      const concurrency = { key: 'space-a', limit: 10 };
      const partitions = new Set(
        Array.from({ length: 2000 }, (_, i) => computePartition({ concurrency }, `task-${i}`))
      );
      expect(partitions.size).toBe(getShardCount(10));
    });

    test('a key never uses a partition twice, even with the largest limits', () => {
      const concurrency = { key: 'big', limit: 100000 };
      const partitions = new Set(
        Array.from({ length: 20000 }, (_, i) => computePartition({ concurrency }, `task-${i}`))
      );
      expect(partitions.size).toBe(MAX_PARTITIONS);
    });
  });

  describe('getShardLimit', () => {
    test('shard limits of a key add up to the key limit', () => {
      for (let limit = 1; limit <= 600; limit++) {
        const concurrency = { key: 'k', limit };
        let total = 0;
        for (let partition = 0; partition < MAX_PARTITIONS; partition++) {
          total += getShardLimit(concurrency, partition) ?? 0;
        }
        expect(total).toBe(limit);
      }
    });

    test('every shard has room for at least min(limit, 2) tasks', () => {
      for (const limit of [1, 2, 3, 5, 7, 11]) {
        const concurrency = { key: 'k', limit };
        for (let partition = 0; partition < MAX_PARTITIONS; partition++) {
          const shardLimit = getShardLimit(concurrency, partition);
          if (shardLimit !== undefined) {
            expect(shardLimit).toBeGreaterThanOrEqual(Math.min(limit, 2));
          }
        }
      }
    });

    test('is undefined for partitions outside of the key shards', () => {
      const concurrency = { key: 'k', limit: 1 };
      const inShard = computePartition({ concurrency }, 'x');
      expect(getShardLimit(concurrency, inShard)).toBe(1);
      expect(getShardLimit(concurrency, (inShard + 1) % MAX_PARTITIONS)).toBeUndefined();
      expect(getShardLimit(concurrency, undefined)).toBeUndefined();
    });

    test('matches the partition computed for a task', () => {
      const concurrency = { key: 'k', limit: 7 };
      for (let i = 0; i < 100; i++) {
        const partition = computePartition({ concurrency }, `task-${i}`);
        expect(getShardLimit(concurrency, partition)).toBeGreaterThan(0);
      }
    });
  });

  test('getKeyShardId names a shard by key and partition', () => {
    expect(getKeyShardId({ key: 'k', limit: 3 }, 9)).toBe('k#9');
  });
});
