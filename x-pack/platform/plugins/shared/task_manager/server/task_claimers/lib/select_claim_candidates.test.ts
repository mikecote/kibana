/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { v4 as uuidv4 } from 'uuid';
import type { TaskClaimCandidate } from '../../task';
import { TaskCost, TaskPriority } from '../../task';
import { TaskTypeDictionary } from '../../task_type_dictionary';
import { mockLogger } from '../../test_utils';
import { computePartition, getKeyShardId, getShardLimit } from '../../lib/partition_routing';
import { ClaimLanes } from './claim_lanes';
import type { KeyShardUsage } from './select_claim_candidates';
import { selectClaimCandidates } from './select_claim_candidates';

const definitions = new TaskTypeDictionary(mockLogger());
definitions.registerTaskDefinitions({
  batchable: {
    title: 'batchable',
    cost: TaskCost.Tiny,
    batch: { maxSize: 4, cost: TaskCost.Normal },
    createTaskRunner: jest.fn(),
    createBatchTaskRunner: jest.fn(),
  },
  normal: { title: 'normal', createTaskRunner: jest.fn() },
  other: { title: 'other', createTaskRunner: jest.fn() },
  tiny: { title: 'tiny', cost: TaskCost.Tiny, createTaskRunner: jest.fn() },
  huge: { title: 'huge', cost: TaskCost.ExtraLarge, createTaskRunner: jest.fn() },
  urgent: { title: 'urgent', priority: TaskPriority.UserInteractive, createTaskRunner: jest.fn() },
});

let time = 0;
function task(taskType: string, overrides: Partial<TaskClaimCandidate> = {}): TaskClaimCandidate {
  return {
    id: uuidv4(),
    taskType,
    runAt: new Date(1000 + time++),
    scheduledAt: new Date(0),
    startedAt: null,
    retryAt: null,
    attempts: 0,
    scope: [],
    status: 'idle',
    ownerId: null,
    traceparent: '',
    ...overrides,
  } as TaskClaimCandidate;
}

const noKeyShards = new Map<string, KeyShardUsage>();
const select = (
  tasks: TaskClaimCandidate[],
  opts: Partial<Parameters<typeof selectClaimCandidates>[0]> = {}
) =>
  selectClaimCandidates({
    tasks,
    definitions,
    capacity: 20,
    generalCapacity: 20,
    runningKeyShards: noKeyShards,
    ...opts,
  });

describe('selectClaimCandidates', () => {
  describe('capacity', () => {
    test('claims tasks in order until the capacity is used', () => {
      const tasks = Array.from({ length: 15 }, () => task('normal'));
      const { tasksToRun, leftOverTasks } = select(tasks);
      expect(tasksToRun).toEqual(tasks.slice(0, 10));
      expect(leftOverTasks).toEqual(tasks.slice(10));
    });

    test('stops at the first task that does not fit, even if smaller tasks follow', () => {
      const first = task('normal');
      const huge = task('huge');
      const tinyTasks = [task('tiny'), task('tiny')];
      const { tasksToRun, leftOverTasks } = select([first, huge, ...tinyTasks], { capacity: 8 });
      expect(tasksToRun).toEqual([first]);
      expect(leftOverTasks).toEqual([huge, ...tinyTasks]);
    });

    test('claims nothing without capacity', () => {
      const tasks = [task('normal')];
      expect(select(tasks, { capacity: 0, generalCapacity: 0 }).tasksToRun).toEqual([]);
    });
  });

  describe('interactive reserve', () => {
    test('tasks other than interactive ones only use the general capacity', () => {
      const tasks = Array.from({ length: 6 }, () => task('normal'));
      const { tasksToRun, leftOverTasks } = select(tasks, { capacity: 20, generalCapacity: 6 });
      expect(tasksToRun).toHaveLength(3);
      expect(leftOverTasks).toHaveLength(3);
    });

    test('interactive tasks can use the reserve', () => {
      const urgent = [task('urgent'), task('urgent')];
      const { tasksToRun } = select(urgent, { capacity: 4, generalCapacity: 0 });
      expect(tasksToRun).toEqual(urgent);
    });

    test('an instance priority makes a task interactive, and overrides the task type', () => {
      const boosted = task('normal', { priority: TaskPriority.UserInteractive });
      const demoted = task('urgent', { priority: TaskPriority.Maintenance });
      expect(select([boosted], { capacity: 2, generalCapacity: 0 }).tasksToRun).toEqual([boosted]);
      expect(select([demoted], { capacity: 2, generalCapacity: 0 }).tasksToRun).toEqual([]);
    });

    test('interactive tasks first, then others use what is left of the general capacity', () => {
      const urgent = [task('urgent'), task('urgent')];
      const others = Array.from({ length: 4 }, () => task('normal'));
      const { tasksToRun } = select([...urgent, ...others], { capacity: 8, generalCapacity: 4 });
      // 2 interactive (4 cost) + 2 others (4 cost, the general capacity)
      expect(tasksToRun).toEqual([...urgent, ...others.slice(0, 2)]);
    });
  });

  describe('concurrency keys', () => {
    const concurrency = { key: 'connector-1', limit: 2 };
    const partition = computePartition({ concurrency }, 'a');
    const keyed = () => task('normal', { concurrency, partition });
    const shardId = getKeyShardId(concurrency, partition);
    const shardLimit = getShardLimit(concurrency, partition)!;

    test('claims at most the shard limit of a key and skips the rest', () => {
      const tasks = [keyed(), keyed(), keyed()];
      const { tasksToRun, limitedTasks, leftOverTasks } = select(tasks);
      expect(shardLimit).toBe(2);
      expect(tasksToRun).toEqual(tasks.slice(0, 2));
      expect(limitedTasks).toEqual(tasks.slice(2));
      // being at a limit is not a capacity problem
      expect(leftOverTasks).toEqual([]);
    });

    test('counts the tasks that are already running', () => {
      const running = new Map([[shardId, { key: 'connector-1', partition, shardLimit, count: 1 }]]);
      const tasks = [keyed(), keyed()];
      const { tasksToRun, limitedTasks } = select(tasks, { runningKeyShards: running });
      expect(tasksToRun).toEqual([tasks[0]]);
      expect(limitedTasks).toEqual([tasks[1]]);
    });

    test('limited tasks do not use up capacity for the tasks after them', () => {
      const running = new Map([[shardId, { key: 'connector-1', partition, shardLimit, count: 2 }]]);
      const limited = Array.from({ length: 30 }, keyed);
      const others = Array.from({ length: 10 }, () => task('normal'));
      const { tasksToRun } = select([...limited, ...others], { runningKeyShards: running });
      expect(tasksToRun).toEqual(others);
    });

    test('skips tasks whose partition is outside the shards of the key', () => {
      const stray = task('normal', { concurrency, partition: (partition + 100) % 256 });
      expect(select([stray]).limitedTasks).toEqual([stray]);
    });
  });

  describe('fairness', () => {
    test('without fairness, the oldest tasks win', () => {
      const flood = Array.from({ length: 30 }, () => task('normal'));
      const small = [task('other'), task('other')];
      const { tasksToRun } = select([...flood, ...small]);
      expect(tasksToRun.filter((t) => t.taskType === 'other')).toHaveLength(0);
    });

    test('groups take turns, so a flood does not starve a small group', () => {
      const flood = Array.from({ length: 30 }, () => task('normal'));
      const small = Array.from({ length: 30 }, () => task('other'));
      const { tasksToRun } = select([...flood, ...small], { fairness: new ClaimLanes() });
      const counts = (type: string) => tasksToRun.filter((t) => t.taskType === type).length;
      expect(counts('normal')).toBe(5);
      expect(counts('other')).toBe(5);
    });

    test('serving an interactive group does not erase how much each standard group already had', () => {
      const lanes = new ClaimLanes();
      // an interactive group that has used a lot, and a standard group that has had its share
      lanes.charge('t:urgent', 20, TaskPriority.UserInteractive);
      lanes.charge('f:a', 6, TaskPriority.Standard);

      const urgent = task('urgent');
      const a = task('normal', { fairnessKey: 'a' });
      const b = task('normal', { fairnessKey: 'b' });
      // room for the interactive task, in the reserve, and for one standard task
      const { tasksToRun } = select([urgent, a, b], {
        fairness: lanes,
        capacity: 4,
        generalCapacity: 2,
      });
      expect(tasksToRun).toEqual([urgent, b]);
    });

    test('fairness keys group tasks across task types', () => {
      const a = Array.from({ length: 20 }, () => task('normal', { fairnessKey: 'space-a' }));
      const b = Array.from({ length: 20 }, () => task('other', { fairnessKey: 'space-b' }));
      const c = Array.from({ length: 20 }, () => task('normal', { fairnessKey: 'space-b' }));
      const { tasksToRun } = select([...a, ...b, ...c], { fairness: new ClaimLanes() });
      const counts = (key: string) => tasksToRun.filter((t) => t.fairnessKey === key).length;
      expect(counts('space-a')).toBe(5);
      expect(counts('space-b')).toBe(5);
    });

    test('shares capacity by cost, not by number of tasks', () => {
      const big = Array.from({ length: 20 }, () => task('normal'));
      const small = Array.from({ length: 20 }, () => task('tiny'));
      const { tasksToRun } = select([...big, ...small], {
        capacity: 12,
        generalCapacity: 12,
        fairness: new ClaimLanes(),
      });
      const cost = (type: string) =>
        tasksToRun.filter((t) => t.taskType === type).length * (type === 'tiny' ? 1 : 2);
      expect(Math.abs(cost('normal') - cost('tiny'))).toBeLessThanOrEqual(2);
    });

    test('shares add up across cycles, one task at a time', () => {
      const lanes = new ClaimLanes();
      const claimed = { normal: 0, other: 0 };
      for (let cycle = 0; cycle < 20; cycle++) {
        const tasks = [
          ...Array.from({ length: 5 }, () => task('normal')),
          ...Array.from({ length: 5 }, () => task('other')),
        ];
        // room for a single task per cycle
        const { tasksToRun } = select(tasks, { capacity: 2, generalCapacity: 2, fairness: lanes });
        claimed[tasksToRun[0].taskType as 'normal' | 'other']++;
      }
      expect(claimed).toEqual({ normal: 10, other: 10 });
    });

    test('a group that was idle does not get a burst of catch-up credit', () => {
      const lanes = new ClaimLanes();
      // `normal` runs alone for a while
      for (let cycle = 0; cycle < 20; cycle++) {
        select(
          Array.from({ length: 5 }, () => task('normal')),
          { capacity: 2, generalCapacity: 2, fairness: lanes }
        );
      }
      const claimed = { normal: 0, other: 0 };
      for (let cycle = 0; cycle < 10; cycle++) {
        const tasks = [
          ...Array.from({ length: 5 }, () => task('normal')),
          ...Array.from({ length: 5 }, () => task('other')),
        ];
        const { tasksToRun } = select(tasks, { capacity: 2, generalCapacity: 2, fairness: lanes });
        claimed[tasksToRun[0].taskType as 'normal' | 'other']++;
      }
      expect(claimed).toEqual({ normal: 5, other: 5 });
    });

    test('higher priority tiers go first, fairness applies within a tier', () => {
      const urgent = Array.from({ length: 3 }, () => task('urgent'));
      const normal = Array.from({ length: 3 }, () => task('normal'));
      const other = Array.from({ length: 3 }, () => task('other'));
      const { tasksToRun } = select([...urgent, ...normal, ...other], {
        capacity: 10,
        generalCapacity: 10,
        fairness: new ClaimLanes(),
      });
      expect(tasksToRun.slice(0, 3)).toEqual(urgent);
      expect(tasksToRun.slice(3).map((t) => t.taskType)).toEqual(['normal', 'other']);
    });

    test('still stops at the first task that does not fit', () => {
      const tasks = [task('normal'), task('huge'), task('tiny', { fairnessKey: 'x' })];
      const { tasksToRun, leftOverTasks } = select(tasks, {
        capacity: 8,
        generalCapacity: 8,
        fairness: new ClaimLanes(),
      });
      expect(tasksToRun.length + leftOverTasks.length).toBe(3);
      expect(tasksToRun.find((t) => t.taskType === 'huge')).toBeUndefined();
    });
  });

  describe('batches', () => {
    test('the tasks of a batch share its cost', () => {
      const tasks = Array.from({ length: 12 }, () => task('batchable'));
      // 3 batches of 4 tasks cost 2 each, not 12 tasks of cost 1
      const { tasksToRun, leftOverTasks } = select(tasks, { capacity: 6, generalCapacity: 6 });
      expect(tasksToRun).toHaveLength(12);
      expect(leftOverTasks).toEqual([]);
    });

    test('only claims the batches that fit', () => {
      const tasks = Array.from({ length: 12 }, () => task('batchable'));
      const { tasksToRun, leftOverTasks } = select(tasks, { capacity: 4, generalCapacity: 4 });
      expect(tasksToRun).toHaveLength(8);
      expect(leftOverTasks).toHaveLength(4);
    });

    test('a task that failed before costs what it costs on its own', () => {
      const retrying = Array.from({ length: 4 }, () => task('batchable', { attempts: 1 }));
      const { tasksToRun } = select(retrying, { capacity: 4, generalCapacity: 4 });
      expect(tasksToRun).toHaveLength(4);
      const first = select(
        Array.from({ length: 8 }, () => task('batchable', { attempts: 1 })),
        { capacity: 4, generalCapacity: 4 }
      );
      // a batch of one is the type's own Tiny cost: 4 tasks of cost 1
      expect(first.tasksToRun).toHaveLength(4);
    });

    test('counts one concurrency key slot per batch', () => {
      const concurrency = { key: 'connector-1', limit: 2 };
      const partition = computePartition({ concurrency }, 'a');
      const keyed = () => task('batchable', { concurrency, partition });
      const { tasksToRun, limitedTasks } = select(Array.from({ length: 12 }, keyed), {
        capacity: 20,
        generalCapacity: 20,
      });
      // a shard of this key has room for two tasks, and a batch is one of them: two batches of four
      expect(getShardLimit(concurrency, partition)).toBe(2);
      expect(tasksToRun).toHaveLength(8);
      expect(limitedTasks).toHaveLength(4);
    });

    test('batches are not mixed across interactive and other tasks', () => {
      const urgent = Array.from({ length: 2 }, () =>
        task('batchable', { priority: TaskPriority.UserInteractive })
      );
      const others = Array.from({ length: 2 }, () => task('batchable'));
      // two batches of cost 2 each, one per class
      const { tasksToRun } = select([...urgent, ...others], { capacity: 4, generalCapacity: 2 });
      expect(tasksToRun).toHaveLength(4);
    });
  });
});
