/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { TaskClaimCandidate } from '../../task';
import type { TaskTypeDictionary } from '../../task_type_dictionary';
import { getEffectivePriority, isInteractivePriority } from '../../lib/get_effective_priority';
import { getKeyShardId, getShardLimit } from '../../lib/partition_routing';
import { getTaskCost } from './get_task_cost';
import { getTaskGroup } from './claim_groups';
import type { ClaimLanes } from './claim_lanes';

/** How many tasks sharing a concurrency key run in one partition of the key on this node. */
export interface KeyShardUsage {
  key: string;
  partition: number;
  shardLimit: number;
  count: number;
}

export interface SelectClaimCandidatesOpts {
  /** Candidates sorted by claim priority: priority descending, then oldest first */
  tasks: TaskClaimCandidate[];
  definitions: TaskTypeDictionary;
  /** Capacity left on this node, in cost units */
  capacity: number;
  /** The part of `capacity` tasks other than interactive ones may use */
  generalCapacity: number;
  /** Running tasks per concurrency key shard, by getKeyShardId() */
  runningKeyShards: Map<string, KeyShardUsage>;
  /** When set, groups of tasks share capacity equally instead of being claimed oldest first */
  fairness?: ClaimLanes;
}

export interface SelectClaimCandidatesResult {
  tasksToRun: TaskClaimCandidate[];
  /** Tasks that did not fit in the capacity left on this node */
  leftOverTasks: TaskClaimCandidate[];
  /** Tasks left out because their concurrency key is at its limit, which is not a capacity issue */
  limitedTasks: TaskClaimCandidate[];
}

/**
 * Picks the tasks to claim, in order, until capacity is used up:
 *  - tasks of a concurrency key are only picked while the key's shard has room
 *  - tasks other than interactive ones only use the general capacity
 *  - with fairness, groups take turns, always serving the group that has had the least capacity
 *    so far; priority tiers still go first
 *  - the first task that does not fit ends the selection even if smaller ones follow, so a large
 *    task is not starved by a stream of small ones
 */
export function selectClaimCandidates({
  tasks,
  definitions,
  capacity,
  generalCapacity,
  runningKeyShards,
  fairness,
}: SelectClaimCandidatesOpts): SelectClaimCandidatesResult {
  const tasksToRun: TaskClaimCandidate[] = [];
  const leftOverTasks: TaskClaimCandidate[] = [];
  const limitedTasks: TaskClaimCandidate[] = [];
  const selectedPerKeyShard = new Map<string, number>();

  let used = 0;
  let usedGeneral = 0;
  let stopped = false;

  // `tasks` arrive sorted by priority, so the tiers are consecutive runs
  const tiers: TaskClaimCandidate[][] = [];
  let previousPriority: number | undefined;
  for (const task of tasks) {
    const priority = getEffectivePriority(task, definitions);
    if (priority !== previousPriority) {
      tiers.push([]);
      previousPriority = priority;
    }
    tiers[tiers.length - 1].push(task);
  }

  // Tasks that will run in a batch share the cost and the concurrency key slot of the batch. The
  // batches are made up the same way when the claimed tasks are run (see planBatches), and a
  // task that failed before runs on its own.
  const roomLeftInBatch = new Map<string, number>();

  const tryClaim = (task: TaskClaimCandidate, group: string, tier: number): boolean => {
    const shardId =
      task.concurrency && task.partition != null
        ? getKeyShardId(task.concurrency, task.partition)
        : undefined;
    const interactive = isInteractivePriority(getEffectivePriority(task, definitions));
    const batch = task.attempts === 0 ? definitions.get(task.taskType)?.batch : undefined;
    const batchKey = batch ? `${task.taskType}|${shardId ?? ''}|${interactive}` : undefined;
    const joinsOpenBatch = batchKey != null && (roomLeftInBatch.get(batchKey) ?? 0) > 0;

    if (joinsOpenBatch) {
      roomLeftInBatch.set(batchKey!, roomLeftInBatch.get(batchKey!)! - 1);
      tasksToRun.push(task);
      return true;
    }

    if (task.concurrency) {
      const shardLimit = getShardLimit(task.concurrency, task.partition);
      const inUse = shardId
        ? (runningKeyShards.get(shardId)?.count ?? 0) + (selectedPerKeyShard.get(shardId) ?? 0)
        : 0;
      if (shardLimit === undefined || inUse >= shardLimit) {
        limitedTasks.push(task);
        return true;
      }
    }

    const cost = batch
      ? (batch.cost ?? definitions.get(task.taskType)!.cost)
      : getTaskCost(task, definitions);
    if (used + cost > capacity || (!interactive && usedGeneral + cost > generalCapacity)) {
      leftOverTasks.push(task);
      return false;
    }

    used += cost;
    if (!interactive) usedGeneral += cost;
    if (shardId) selectedPerKeyShard.set(shardId, (selectedPerKeyShard.get(shardId) ?? 0) + 1);
    if (batchKey) roomLeftInBatch.set(batchKey, batch!.maxSize - 1);
    fairness?.charge(group, cost, tier);
    tasksToRun.push(task);
    return true;
  };

  for (const tierTasks of tiers) {
    const tierPriority = getEffectivePriority(tierTasks[0], definitions);
    if (stopped) {
      leftOverTasks.push(...tierTasks);
      continue;
    }

    if (!fairness) {
      for (let i = 0; i < tierTasks.length; i++) {
        if (!tryClaim(tierTasks[i], '', tierPriority)) {
          stopped = true;
          leftOverTasks.push(...tierTasks.slice(i + 1));
          break;
        }
      }
      continue;
    }

    // fair: one queue per group, serve the group with the lowest virtual time
    const queues = new Map<string, TaskClaimCandidate[]>();
    for (const task of tierTasks) {
      const group = getTaskGroup(task);
      const queue = queues.get(group);
      if (queue) queue.push(task);
      else queues.set(group, [task]);
    }

    while (queues.size > 0 && !stopped) {
      let nextGroup: string | undefined;
      let lowest = Infinity;
      for (const group of queues.keys()) {
        const time = fairness.getVirtualTime(group, tierPriority);
        if (time < lowest) {
          lowest = time;
          nextGroup = group;
        }
      }
      const queue = queues.get(nextGroup!)!;
      const task = queue.shift()!;
      if (queue.length === 0) queues.delete(nextGroup!);
      if (!tryClaim(task, nextGroup!, tierPriority)) stopped = true;
    }

    for (const queue of queues.values()) leftOverTasks.push(...queue);
  }

  return { tasksToRun, leftOverTasks, limitedTasks };
}
