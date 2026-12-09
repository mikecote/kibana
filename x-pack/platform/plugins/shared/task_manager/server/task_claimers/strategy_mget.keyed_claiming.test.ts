/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { CLAIM_STRATEGY_MGET, DEFAULT_KIBANAS_PER_PARTITION } from '../config';
import type { TaskClaimCandidate } from '../task';
import { TaskPriority } from '../task';
import type { SearchOpts } from '../task_store';
import { TaskTypeDictionary } from '../task_type_dictionary';
import { mockLogger } from '../test_utils';
import { TaskClaiming, INTERACTIVE_PROBE_INTERVAL } from '../queries/task_claiming';
import { taskStoreMock } from '../task_store.mock';
import { TaskPartitioner } from '../lib/task_partitioner';
import {
  createDiscoveryServiceMock,
  createFindSO,
} from '../kibana_discovery_service/mock_kibana_discovery_service';
import type { KeyShardUsage } from './lib/select_claim_candidates';

const logger = mockLogger();

const definitions = new TaskTypeDictionary(logger);
definitions.registerTaskDefinitions({
  flood: { title: 'flood', createTaskRunner: jest.fn() },
  small: { title: 'small', createTaskRunner: jest.fn() },
  urgent: { title: 'urgent', priority: TaskPriority.UserInteractive, createTaskRunner: jest.fn() },
});

const discovery = createDiscoveryServiceMock('test');
discovery.getActiveKibanaNodes.mockResolvedValue([
  createFindSO('test', '2024-08-10T10:00:00.000Z'),
]);

function setup({
  partitions = [1, 3],
  designated = [1],
  capacity = 10,
  general,
  fair = false,
  running = new Map<string, KeyShardUsage>(),
}: {
  partitions?: number[];
  designated?: number[];
  capacity?: number;
  general?: number;
  fair?: boolean;
  running?: Map<string, KeyShardUsage>;
} = {}) {
  const taskPartitioner = new TaskPartitioner({
    podName: 'test',
    kibanaDiscoveryService: discovery,
    kibanasPerPartition: DEFAULT_KIBANAS_PER_PARTITION,
    logger,
  });
  jest.spyOn(taskPartitioner, 'getPartitions').mockResolvedValue(partitions);
  jest.spyOn(taskPartitioner, 'getDesignatedPartitions').mockReturnValue(designated);

  const store = taskStoreMock.create({ taskManagerId: 'test' });
  store.msearch.mockResolvedValue({ docs: [], versionMap: new Map() });

  const taskClaiming = new TaskClaiming({
    logger,
    strategy: CLAIM_STRATEGY_MGET,
    definitions,
    taskStore: store,
    excludedTaskTypes: [],
    maxAttempts: 2,
    getAvailableCapacity: () => capacity,
    getGeneralCapacity: general === undefined ? undefined : () => general,
    getRunningKeyShards: () => running,
    fairClaiming: fair,
    taskPartitioner,
  });

  const claim = () =>
    taskClaiming.claimAvailableTasksIfCapacityIsAvailable({
      claimOwnershipUntil: new Date(),
    });
  const searchesOf = (call: number): SearchOpts[] => store.msearch.mock.calls[call][0] ?? [];
  const queryOf = (call: number, search = 0) => JSON.stringify(searchesOf(call)[search].query);

  return { taskClaiming, store, claim, searchesOf, queryOf };
}

const candidates = (taskType: string, count: number) =>
  Array.from({ length: count }, () => ({ taskType }) as TaskClaimCandidate);

describe('claiming with concurrency keys, fairness and an interactive reserve', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('concurrency keys', () => {
    test('leaves keyed tasks out of every partition but the ones this node is designated for', async () => {
      const { claim, searchesOf } = setup({ designated: [1] });
      await claim();
      for (const search of searchesOf(0)) {
        expect(search.query?.bool?.must_not).toContainEqual({
          bool: {
            must: [{ exists: { field: 'task.concurrency.key' } }],
            must_not: [{ terms: { 'task.partition': [1] } }],
          },
        });
      }
    });

    test('leaves keyed tasks out entirely when the node has no partitions', async () => {
      const { claim, searchesOf } = setup({ partitions: [], designated: [] });
      await claim();
      for (const search of searchesOf(0)) {
        expect(search.query?.bool?.must_not).toContainEqual({
          bool: { must: [{ exists: { field: 'task.concurrency.key' } }] },
        });
      }
    });

    test('leaves out the shards of a key that are at their limit on this node', async () => {
      const running = new Map<string, KeyShardUsage>([
        ['full#1', { key: 'full', partition: 1, shardLimit: 2, count: 2 }],
        ['room#3', { key: 'room', partition: 3, shardLimit: 2, count: 1 }],
      ]);
      const { claim, queryOf } = setup({ running });
      await claim();
      expect(queryOf(0)).toContain(
        JSON.stringify({
          bool: {
            filter: [
              { term: { 'task.concurrency.key': 'full' } },
              { term: { 'task.partition': 1 } },
            ],
          },
        })
      );
      expect(queryOf(0)).not.toContain('"room"');
    });
  });

  describe('fairness lanes', () => {
    const truncatedFlood = {
      docs: [],
      versionMap: new Map(),
      searches: [{ docs: candidates('flood', 80), total: 5000, took: 1 }],
    };

    test('sends a single search while nothing is truncated', async () => {
      const { claim, searchesOf, store } = setup({ fair: true });
      store.msearch.mockResolvedValue({
        docs: [],
        versionMap: new Map(),
        searches: [{ docs: candidates('flood', 20), total: 20, took: 1 }],
      });
      await claim();
      await claim();
      expect(searchesOf(0)).toHaveLength(1);
      expect(searchesOf(1)).toHaveLength(1);
    });

    test('moves a flooding group to a search of its own on the next cycle', async () => {
      const { claim, searchesOf, queryOf, store } = setup({ fair: true });
      store.msearch.mockResolvedValueOnce(truncatedFlood);
      await claim();
      expect(searchesOf(0)).toHaveLength(1);

      await claim();
      const second = searchesOf(1);
      expect(second).toHaveLength(2);
      // lane for the group first, then everything else without it
      expect(queryOf(1, 0)).toContain(JSON.stringify({ term: { 'task.taskType': 'flood' } }));
      expect(JSON.stringify(second[1].query?.bool?.must_not)).toContain('"task.taskType":"flood"');
    });

    test('drops the lane once its backlog has been drained', async () => {
      const { claim, searchesOf, store } = setup({ fair: true });
      store.msearch.mockResolvedValueOnce(truncatedFlood);
      await claim();
      store.msearch.mockResolvedValueOnce({
        docs: [],
        versionMap: new Map(),
        searches: [
          { docs: candidates('flood', 10), total: 10, took: 1 },
          { docs: candidates('small', 2), total: 2, took: 1 },
        ],
      });
      await claim();
      expect(searchesOf(1)).toHaveLength(2);
      await claim();
      expect(searchesOf(2)).toHaveLength(1);
    });

    test('does not use lanes unless fair claiming is on', async () => {
      const { claim, searchesOf, store } = setup({ fair: false });
      store.msearch.mockResolvedValue(truncatedFlood);
      await claim();
      await claim();
      expect(searchesOf(1)).toHaveLength(1);
    });
  });

  describe('interactive reserve', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('searches for all tasks while there is general capacity', async () => {
      const { claim, queryOf } = setup({ capacity: 10, general: 4 });
      await claim();
      expect(queryOf(0)).not.toContain('task.priority');
    });

    test('searches only for interactive tasks when only the reserve is left', async () => {
      const { claim, queryOf } = setup({ capacity: 4, general: 0 });
      await claim();
      expect(queryOf(0)).toContain(
        JSON.stringify({ range: { 'task.priority': { gte: TaskPriority.UserInteractive } } })
      );
      // a task type that is interactive only counts when the instance has no priority of its own
      expect(queryOf(0)).toContain(
        JSON.stringify({
          bool: {
            filter: [{ terms: { 'task.taskType': ['urgent'] } }],
            must_not: [{ exists: { field: 'task.priority' } }],
          },
        })
      );
    });

    test('looks for interactive tasks every few seconds, not on every poll', async () => {
      const { claim, store } = setup({ capacity: 4, general: 0 });
      await claim();
      await claim();
      expect(store.msearch).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(INTERACTIVE_PROBE_INTERVAL);
      await claim();
      expect(store.msearch).toHaveBeenCalledTimes(2);
    });

    test('looks right away when asked to, for example after a claim nudge', async () => {
      const { claim, store, taskClaiming } = setup({ capacity: 4, general: 0 });
      await claim();
      taskClaiming.requestInteractiveProbe();
      await claim();
      expect(store.msearch).toHaveBeenCalledTimes(2);
    });

    test('looks again right away after a look that found interactive tasks', async () => {
      const { claim, taskClaiming } = setup({ capacity: 4, general: 0 });
      const claimer = jest
        .fn()
        .mockResolvedValueOnce({ stats: {}, docs: [{ id: 'task-1' }] })
        .mockResolvedValue({ stats: {}, docs: [] });
      // @ts-expect-error replaces the private claimer to control what a look finds
      taskClaiming.taskClaimer = claimer;

      await claim();
      await claim(); // follows right away, without waiting for the interval
      expect(claimer).toHaveBeenCalledTimes(2);

      // nothing found, so it goes back to every few seconds
      await claim();
      expect(claimer).toHaveBeenCalledTimes(2);
    });

    test('does not hold back claims when there is general capacity', async () => {
      const { claim, store } = setup({ capacity: 10, general: 2 });
      await claim();
      await claim();
      expect(store.msearch).toHaveBeenCalledTimes(2);
    });
  });
});
