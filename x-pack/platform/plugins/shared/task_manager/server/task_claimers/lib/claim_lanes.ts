/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { TaskClaimCandidate } from '../../task';
import { getTaskGroup } from './claim_groups';

export const MAX_GROUP_LANES = 3;
// Most tasks one batch lane search returns. Elasticsearch caps a search at 10,000 results, and
// one search failing fails the whole claim cycle.
export const BATCH_LANE_MAX_DOCS = 2000;
// A group that fills more than this share of the window of the main search is moved to a search
// of its own. With one more than the lanes there are, every group over the share gets a lane.
const GROUP_DOMINANCE = 1 / (MAX_GROUP_LANES + 1);
// Prune the virtual time of groups that fell behind the clock, so the map stays bounded.
const MAX_TRACKED_GROUPS = 1000;

export interface SearchSummary {
  docs: TaskClaimCandidate[];
  total: number;
}

const isTruncated = ({ docs, total }: SearchSummary) => total > docs.length;

/**
 * State a node carries from one claim cycle to the next. It is in memory only, so it adds no
 * Elasticsearch requests:
 *  - which fairness groups are searched on their own ("lanes"). The search is oldest first, so a
 *    group with a large backlog fills the whole window and hides every other group. When a
 *    truncated search is mostly one group, that group gets its own search next cycle and is left
 *    out of the others. A lane goes away as soon as its own search comes back complete.
 *  - the virtual time of each fairness group, used to share capacity between groups. Each priority
 *    tier has its own, so serving a higher tier doesn't move the standing of the lower ones.
 *
 * Groups of tasks that share a concurrency key get lanes without fairness being on too, because
 * a key at its limit leaves most of its tasks unclaimable, and they would fill the window.
 */
export class ClaimLanes {
  // Start-time fair queuing: the clock follows the virtual time of the group served last, and a
  // group that was idle starts from the clock, so it does not get a burst of catch-up credit.
  private readonly clocks = new Map<number, number>();
  public readonly virtualTime = new Map<string, number>();
  private groupLanes: string[] = [];
  private batchLaneTypes: string[] = [];

  public getClock(tier = 0): number {
    return this.clocks.get(tier) ?? 0;
  }

  public getGroupLanes(): string[] {
    return this.groupLanes;
  }

  /**
   * Task types that allow batches and have more tasks waiting than the main search shows. They
   * are searched together, with room for the tasks of all the batches a node can run.
   */
  public getBatchLaneTypes(): string[] {
    return this.batchLaneTypes;
  }

  public getVirtualTime(group: string, tier = 0): number {
    return Math.max(this.virtualTime.get(`${tier}|${group}`) ?? 0, this.getClock(tier));
  }

  public charge(group: string, cost: number, tier = 0) {
    const start = this.getVirtualTime(group, tier);
    this.clocks.set(tier, Math.max(this.getClock(tier), start));
    this.virtualTime.set(`${tier}|${group}`, start + cost);
  }

  /**
   * Call after every cycle with what the searches returned.
   * @param main the search for everything that isn't in a lane
   * @param groupLanes the searches of this cycle's group lanes, by group
   * @param batchLane the search of this cycle's batch lane, if there was one
   * @param isBatchType whether tasks of a type run in batches
   * @param fair whether groups share capacity. Without it only the groups of a concurrency key get lanes
   */
  public update({
    main,
    groupLanes,
    batchLane,
    isBatchType,
    fair,
  }: {
    main?: SearchSummary;
    groupLanes: Map<string, SearchSummary>;
    batchLane?: SearchSummary;
    isBatchType: (taskType: string) => boolean;
    fair: boolean;
  }) {
    const canHaveLane = (group: string) => fair || group.startsWith('c:');
    const nextGroupLanes: string[] = [];
    for (const group of this.groupLanes) {
      const summary = groupLanes.get(group);
      if (summary && isTruncated(summary) && canHaveLane(group)) nextGroupLanes.push(group);
    }

    const mainIsTruncated = main != null && main.docs.length > 0 && isTruncated(main);

    if (mainIsTruncated && nextGroupLanes.length < MAX_GROUP_LANES) {
      const counts = new Map<string, number>();
      for (const doc of main.docs) {
        const group = getTaskGroup(doc);
        counts.set(group, (counts.get(group) ?? 0) + 1);
      }
      for (const [group, count] of counts) {
        if (
          nextGroupLanes.length < MAX_GROUP_LANES &&
          canHaveLane(group) &&
          count / main.docs.length > GROUP_DOMINANCE &&
          !nextGroupLanes.includes(group)
        ) {
          nextGroupLanes.push(group);
        }
      }
    }
    this.groupLanes = nextGroupLanes;

    // Batches only help if there are enough tasks in the window to fill them, which the main
    // search is too small for. Keep the types that already have a lane while their search is full.
    const nextBatchTypes = new Set<string>();
    if (batchLane && isTruncated(batchLane)) {
      this.batchLaneTypes.forEach((taskType) => nextBatchTypes.add(taskType));
    }
    if (mainIsTruncated) {
      for (const doc of main.docs) {
        if (isBatchType(doc.taskType)) nextBatchTypes.add(doc.taskType);
      }
    }
    this.batchLaneTypes = [...nextBatchTypes];

    this.pruneVirtualTime();
  }

  private pruneVirtualTime() {
    if (this.virtualTime.size <= MAX_TRACKED_GROUPS) return;
    for (const [id, time] of this.virtualTime) {
      if (time <= this.getClock(Number(id.slice(0, id.indexOf('|'))))) this.virtualTime.delete(id);
    }
  }
}
