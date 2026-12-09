/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { TaskClaimCandidate } from '../../task';
import type { SearchSummary } from './claim_lanes';
import { ClaimLanes, MAX_GROUP_LANES } from './claim_lanes';

const docs = (counts: Record<string, number>): TaskClaimCandidate[] =>
  Object.entries(counts).flatMap(([taskType, count]) =>
    Array.from({ length: count }, () => ({ taskType }) as TaskClaimCandidate)
  );

const update = (
  lanes: ClaimLanes,
  main: SearchSummary | undefined,
  groupLanes: Map<string, SearchSummary> = new Map(),
  extra: {
    batchLane?: SearchSummary;
    isBatchType?: (taskType: string) => boolean;
    fair?: boolean;
  } = {}
) =>
  lanes.update({
    main,
    groupLanes,
    isBatchType: extra.isBatchType ?? (() => false),
    fair: extra.fair ?? true,
    batchLane: extra.batchLane,
  });

describe('ClaimLanes', () => {
  test('has no lanes at first', () => {
    expect(new ClaimLanes().getGroupLanes()).toEqual([]);
  });

  test('does not make lanes when the search returned everything that matched', () => {
    const lanes = new ClaimLanes();
    const returned = docs({ flood: 80 });
    update(lanes, { docs: returned, total: 80 }, new Map());
    expect(lanes.getGroupLanes()).toEqual([]);
  });

  test('a group that fills most of a truncated search gets a lane', () => {
    const lanes = new ClaimLanes();
    update(lanes, { docs: docs({ flood: 70, small: 10 }), total: 5000 }, new Map());
    expect(lanes.getGroupLanes()).toEqual(['t:flood']);
  });

  test('a group that fills a whole truncated search gets a lane', () => {
    const lanes = new ClaimLanes();
    update(lanes, { docs: docs({ flood: 80 }), total: 5000 }, new Map());
    expect(lanes.getGroupLanes()).toEqual(['t:flood']);
  });

  test('no group dominating means no lane', () => {
    const lanes = new ClaimLanes();
    update(lanes, { docs: docs({ a: 16, b: 16, c: 16, d: 16, e: 16 }), total: 5000 }, new Map());
    expect(lanes.getGroupLanes()).toEqual([]);
  });

  test('several groups that share a truncated search all get a lane', () => {
    const two = new ClaimLanes();
    update(two, { docs: docs({ a: 40, b: 40 }), total: 5000 }, new Map());
    expect(two.getGroupLanes().sort()).toEqual(['t:a', 't:b']);

    const three = new ClaimLanes();
    update(three, { docs: docs({ a: 27, b: 27, c: 26 }), total: 5000 }, new Map());
    expect(three.getGroupLanes().sort()).toEqual(['t:a', 't:b', 't:c']);
  });

  test('a small group behind the groups that fill the search gets no lane of its own', () => {
    const lanes = new ClaimLanes();
    update(lanes, { docs: docs({ a: 38, b: 38, small: 4 }), total: 5000 }, new Map());
    expect(lanes.getGroupLanes().sort()).toEqual(['t:a', 't:b']);
  });

  test('fairness keys and concurrency keys name their own groups', () => {
    const lanes = new ClaimLanes();
    const returned = [
      ...Array.from({ length: 30 }, () => ({ taskType: 'x', fairnessKey: 'space-a' })),
      ...Array.from({ length: 2 }, () => ({ taskType: 'x' })),
    ] as TaskClaimCandidate[];
    update(lanes, { docs: returned, total: 500 }, new Map());
    expect(lanes.getGroupLanes()).toEqual(['f:space-a']);

    const keyed = Array.from({ length: 10 }, () => ({
      taskType: 'x',
      concurrency: { key: 'connector-1', limit: 4 },
    })) as TaskClaimCandidate[];
    const other = new ClaimLanes();
    update(other, { docs: keyed, total: 500 }, new Map());
    expect(other.getGroupLanes()).toEqual(['c:connector-1']);
  });

  test('a lane stays while its own search is truncated and goes away once it is complete', () => {
    const lanes = new ClaimLanes();
    update(lanes, { docs: docs({ flood: 80 }), total: 5000 }, new Map());
    expect(lanes.getGroupLanes()).toEqual(['t:flood']);

    // main search no longer sees the group, the lane still has a backlog
    update(
      lanes,
      { docs: docs({ small: 3 }), total: 3 },
      new Map([['t:flood', { docs: docs({ flood: 80 }), total: 900 }]])
    );
    expect(lanes.getGroupLanes()).toEqual(['t:flood']);

    update(
      lanes,
      { docs: docs({ small: 3 }), total: 3 },
      new Map([['t:flood', { docs: docs({ flood: 40 }), total: 40 }]])
    );
    expect(lanes.getGroupLanes()).toEqual([]);
  });

  test('has at most MAX_GROUP_LANES lanes', () => {
    const lanes = new ClaimLanes();
    for (let i = 0; i < MAX_GROUP_LANES + 2; i++) {
      const current = lanes.getGroupLanes();
      const summaries = new Map(
        current.map((group) => [group, { docs: docs({ [group.slice(2)]: 80 }), total: 900 }])
      );
      update(lanes, { docs: docs({ [`flood${i}`]: 80 }), total: 5000 }, summaries);
    }
    expect(lanes.getGroupLanes()).toHaveLength(MAX_GROUP_LANES);
  });

  test('has no state to keep when there are no groups', () => {
    const lanes = new ClaimLanes();
    update(lanes, undefined, new Map());
    expect(lanes.getGroupLanes()).toEqual([]);
  });

  test('does not make lanes for task types or fairness keys unless groups share capacity', () => {
    const lanes = new ClaimLanes();
    update(lanes, { docs: docs({ flood: 80 }), total: 5000 }, new Map(), { fair: false });
    expect(lanes.getGroupLanes()).toEqual([]);
  });

  test('makes lanes for concurrency keys whether or not groups share capacity', () => {
    const lanes = new ClaimLanes();
    const keyed = Array.from({ length: 70 }, () => ({
      taskType: 'x',
      concurrency: { key: 'connector-1', limit: 4 },
    })) as TaskClaimCandidate[];
    update(lanes, { docs: [...keyed, ...docs({ other: 10 })], total: 5000 }, new Map(), {
      fair: false,
    });
    expect(lanes.getGroupLanes()).toEqual(['c:connector-1']);

    // and keeps it while its own search is truncated, but not the lanes of other kinds of group
    const summaries = new Map([['c:connector-1', { docs: keyed, total: 900 }]]);
    update(lanes, { docs: docs({ other: 10 }), total: 10 }, summaries, { fair: false });
    expect(lanes.getGroupLanes()).toEqual(['c:connector-1']);
  });

  describe('virtual time', () => {
    test('is kept per priority tier, so serving one tier leaves the others where they were', () => {
      const lanes = new ClaimLanes();
      lanes.charge('t:a', 2, 50);
      lanes.charge('t:b', 2, 50);
      lanes.charge('t:urgent', 20, 100);

      expect(lanes.getClock(100)).toBe(0);
      expect(lanes.getVirtualTime('t:urgent', 100)).toBe(20);
      // standard tier: a and b are still where they were, not lifted to the urgent group's time
      expect(lanes.getClock(50)).toBe(0);
      expect(lanes.getVirtualTime('t:a', 50)).toBe(2);
      expect(lanes.getVirtualTime('t:never-served', 50)).toBe(0);
    });

    test('a group that was idle starts from the clock of its tier, without catch-up credit', () => {
      const lanes = new ClaimLanes();
      lanes.charge('t:busy', 10, 50);
      lanes.charge('t:busy', 10, 50);
      expect(lanes.getVirtualTime('t:newcomer', 50)).toBe(10);
    });
  });

  describe('batch lane', () => {
    const isBatchType = (taskType: string) => taskType === 'batchable';

    test('types that allow batches get a lane when the main search is truncated and has them', () => {
      const lanes = new ClaimLanes();
      update(lanes, { docs: docs({ batchable: 5, other: 75 }), total: 5000 }, new Map(), {
        isBatchType,
        fair: false,
      });
      expect(lanes.getBatchLaneTypes()).toEqual(['batchable']);
    });

    test('no lane when everything fit in the main search', () => {
      const lanes = new ClaimLanes();
      update(lanes, { docs: docs({ batchable: 5, other: 75 }), total: 80 }, new Map(), {
        isBatchType,
      });
      expect(lanes.getBatchLaneTypes()).toEqual([]);
    });

    test('no lane for types that do not allow batches', () => {
      const lanes = new ClaimLanes();
      update(lanes, { docs: docs({ other: 80 }), total: 5000 }, new Map(), { isBatchType });
      expect(lanes.getBatchLaneTypes()).toEqual([]);
    });

    test('the lane stays while its search is full and goes away once it is not', () => {
      const lanes = new ClaimLanes();
      update(lanes, { docs: docs({ batchable: 5, other: 75 }), total: 5000 }, new Map(), {
        isBatchType,
      });

      update(lanes, { docs: docs({ other: 10 }), total: 10 }, new Map(), {
        isBatchType,
        batchLane: { docs: docs({ batchable: 500 }), total: 3000 },
      });
      expect(lanes.getBatchLaneTypes()).toEqual(['batchable']);

      update(lanes, { docs: docs({ other: 10 }), total: 10 }, new Map(), {
        isBatchType,
        batchLane: { docs: docs({ batchable: 200 }), total: 200 },
      });
      expect(lanes.getBatchLaneTypes()).toEqual([]);
    });
  });
});
