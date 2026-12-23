/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import murmurhash from 'murmurhash';
import type { TaskConcurrency } from '../task';

export const MAX_PARTITIONS = 256;

// Every shard of a keyed task group gets about this many slots, which keeps a key's tasks
// spread over limit / SLOTS_PER_SHARD partitions (and so over that many nodes).
export const SLOTS_PER_SHARD = 2;

/**
 * Number of partitions a concurrency key is spread over.
 */
export function getShardCount(limit: number): number {
  return Math.min(MAX_PARTITIONS, Math.max(1, Math.floor(limit / SLOTS_PER_SHARD)));
}

function keyOffset(key: string): number {
  return murmurhash.v3(key) % MAX_PARTITIONS;
}

/**
 * Plain tasks are spread over partitions by id. Tasks with a concurrency key are routed by key
 * instead, to `getShardCount(limit)` consecutive partitions, so a single node (the partition's
 * designated owner) can enforce that shard's part of the limit without coordinating.
 */
export function computePartition(
  task: { partition?: number; concurrency?: TaskConcurrency },
  id: string
): number {
  if (task.concurrency) {
    // A task that gained a key after it was created may sit outside the shards of its key, where
    // it could never be claimed, so it moves to one of them.
    if (task.partition != null && getShardLimit(task.concurrency, task.partition) !== undefined) {
      return task.partition;
    }
    const { key, limit } = task.concurrency;
    const shardIndex = murmurhash.v3(id) % getShardCount(limit);
    return (keyOffset(key) + shardIndex) % MAX_PARTITIONS;
  }
  if (task.partition != null) return task.partition;
  return murmurhash.v3(id) % MAX_PARTITIONS;
}

/**
 * The part of a key's limit that belongs to the shard stored in `partition`. Undefined when the
 * partition is outside the key's current shards (for example the limit was lowered after the
 * task was scheduled), in which case the task has no designated owner and must not be claimed.
 */
export function getShardLimit(
  concurrency: TaskConcurrency,
  partition: number | undefined
): number | undefined {
  if (partition == null) return undefined;
  const shards = getShardCount(concurrency.limit);
  const shardIndex = (partition - keyOffset(concurrency.key) + MAX_PARTITIONS) % MAX_PARTITIONS;
  if (shardIndex >= shards) return undefined;
  return Math.floor(concurrency.limit / shards) + (shardIndex < concurrency.limit % shards ? 1 : 0);
}

/**
 * Identifies the counter a running keyed task is tracked under on a node.
 */
export function getKeyShardId(concurrency: TaskConcurrency, partition: number): string {
  return `${concurrency.key}#${partition}`;
}
