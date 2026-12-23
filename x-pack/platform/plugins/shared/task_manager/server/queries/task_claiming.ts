/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/*
 * This module contains helpers for managing the task manager storage layer.
 */
import type { Observable } from 'rxjs';
import { Subject } from 'rxjs';
import { groupBy, isPlainObject } from 'lodash';

import type { Logger } from '@kbn/core/server';

import type { Result } from '../lib/result_type';
import { asOk, asErr } from '../lib/result_type';
import type { ConcreteTaskInstance } from '../task';
import type { TaskClaim } from '../task_events';

import type { TaskTypeDictionary } from '../task_type_dictionary';
import type { TaskStore } from '../task_store';
import { FillPoolResult } from '../lib/fill_pool';
import type { TaskClaimerOpts, TaskClaimerFn, ClaimOwnershipResult } from '../task_claimers';
import { getTaskClaimer } from '../task_claimers';
import type { TaskPartitioner } from '../lib/task_partitioner';
import { createWrappedLogger } from '../lib/wrapped_logger';
import type { TaskExecutionControlState } from '../execution_control';
import { DEFAULT_EXECUTION_CONTROL_STATE } from '../execution_control';
import { ClaimLanes } from '../task_claimers/lib/claim_lanes';
import type { KeyShardUsage } from '../task_claimers/lib/select_claim_candidates';

export type { ClaimOwnershipResult } from '../task_claimers';
export interface TaskClaimingOpts {
  logger: Logger;
  strategy: string;
  definitions: TaskTypeDictionary;
  taskStore: TaskStore;
  maxAttempts: number;
  excludedTaskTypes: string[];
  // Ids of individual tasks held back by configuration. Defaults to none.
  excludedTaskIds?: string[];
  getAvailableCapacity: (taskType?: string) => number;
  // The part of the capacity that tasks other than interactive ones may use, when some is reserved
  // for interactive tasks. Defaults to all of the capacity.
  getGeneralCapacity?: () => number;
  // Running tasks per concurrency key shard, by shard id. Defaults to none.
  getRunningKeyShards?: () => Map<string, KeyShardUsage>;
  // Share capacity equally between groups of tasks instead of claiming oldest first
  fairClaiming?: boolean;
  taskPartitioner: TaskPartitioner;
  // Runtime task execution control (pause/resume). Defaults to unpaused.
  getExecutionControlState?: () => TaskExecutionControlState;
}

export interface OwnershipClaimingOpts {
  claimOwnershipUntil: Date;
  size: number;
  taskTypes: Set<string>;
}

export interface FetchResult {
  docs: ConcreteTaskInstance[];
}

export function isClaimOwnershipResult(result: unknown): result is ClaimOwnershipResult {
  return (
    isPlainObject((result as ClaimOwnershipResult).stats) &&
    Array.isArray((result as ClaimOwnershipResult).docs)
  );
}

export enum BatchConcurrency {
  Unlimited,
  Limited,
}

export type TaskClaimingBatches = Array<UnlimitedBatch | LimitedBatch>;
export interface TaskClaimingBatch<Concurrency extends BatchConcurrency, TaskType> {
  concurrency: Concurrency;
  tasksTypes: TaskType;
}
export type UnlimitedBatch = TaskClaimingBatch<BatchConcurrency.Unlimited, Set<string>>;
export type LimitedBatch = TaskClaimingBatch<BatchConcurrency.Limited, string>;

export const TASK_MANAGER_MARK_AS_CLAIMED = 'mark-available-tasks-as-claimed';

// While only the capacity reserved for interactive tasks is left, look for interactive tasks this
// often (and right away when a claim nudge arrives), instead of on every poll.
export const INTERACTIVE_PROBE_INTERVAL = 3000;

export class TaskClaiming {
  public readonly errors$ = new Subject<Error>();
  public readonly maxAttempts: number;

  private definitions: TaskTypeDictionary;
  private events$: Subject<TaskClaim>;
  private taskStore: TaskStore;
  private getAvailableCapacity: (taskType?: string) => number;
  private readonly getGeneralCapacity?: () => number;
  private readonly getRunningKeyShards?: () => Map<string, KeyShardUsage>;
  private readonly claimLanes = new ClaimLanes();
  private readonly fairClaiming: boolean;
  private lastInteractiveProbe = 0;
  private interactiveProbeRequested = false;
  private logger: Logger;
  private readonly taskClaimingBatchesByType: TaskClaimingBatches;
  private readonly taskMaxAttempts: Record<string, number>;
  private readonly staticExcludedTaskTypes: string[];
  private readonly staticExcludedTaskIds: string[];
  private readonly getExecutionControlState: () => TaskExecutionControlState;
  private readonly taskClaimer: TaskClaimerFn;
  private readonly taskPartitioner: TaskPartitioner;

  /**
   * Constructs a new TaskStore.
   * @param {TaskClaimingOpts} opts
   * @prop {number} maxAttempts - The maximum number of attempts before a task will be abandoned
   * @prop {TaskDefinition} definition - The definition of the task being run
   */
  constructor(opts: TaskClaimingOpts) {
    this.definitions = opts.definitions;
    this.maxAttempts = opts.maxAttempts;
    this.taskStore = opts.taskStore;
    this.getAvailableCapacity = opts.getAvailableCapacity;
    this.getGeneralCapacity = opts.getGeneralCapacity;
    this.getRunningKeyShards = opts.getRunningKeyShards;
    this.fairClaiming = opts.fairClaiming ?? false;
    this.logger = createWrappedLogger({ logger: opts.logger, tags: ['taskClaiming'] });
    this.taskClaimingBatchesByType = this.partitionIntoClaimingBatches(this.definitions);
    this.taskMaxAttempts = Object.fromEntries(this.normalizeMaxAttempts(this.definitions));
    this.staticExcludedTaskTypes = opts.excludedTaskTypes;
    this.staticExcludedTaskIds = opts.excludedTaskIds ?? [];
    this.getExecutionControlState =
      opts.getExecutionControlState ?? (() => DEFAULT_EXECUTION_CONTROL_STATE);
    this.taskClaimer = getTaskClaimer(this.logger, opts.strategy);
    this.events$ = new Subject<TaskClaim>();
    this.taskPartitioner = opts.taskPartitioner;
  }

  private partitionIntoClaimingBatches(definitions: TaskTypeDictionary): TaskClaimingBatches {
    const { limitedConcurrency, unlimitedConcurrency, skippedTypes } = groupBy(
      definitions.getAllDefinitions(),
      (definition) =>
        definition.maxConcurrency
          ? 'limitedConcurrency'
          : definition.maxConcurrency === 0
            ? 'skippedTypes'
            : 'unlimitedConcurrency'
    );

    if (skippedTypes?.length) {
      this.logger.info(
        `Task Manager will never claim tasks of the following types as their "maxConcurrency" is set to 0: ${skippedTypes
          .map(({ type }) => type)
          .join(', ')}`
      );
    }
    return [
      ...(unlimitedConcurrency
        ? [asUnlimited(new Set(unlimitedConcurrency.map(({ type }) => type)))]
        : []),
      ...(limitedConcurrency ? limitedConcurrency.map(({ type }) => asLimited(type)) : []),
    ];
  }

  private normalizeMaxAttempts(definitions: TaskTypeDictionary) {
    return new Map(
      [...definitions].map(([type, { maxAttempts }]) => [type, maxAttempts || this.maxAttempts])
    );
  }

  private claimingBatchIndex = 0;
  private getClaimingBatches() {
    // return all batches, starting at index and cycling back to where we began
    const batch = [
      ...this.taskClaimingBatchesByType.slice(this.claimingBatchIndex),
      ...this.taskClaimingBatchesByType.slice(0, this.claimingBatchIndex),
    ];
    // shift claimingBatchIndex by one so that next cycle begins at the next index
    this.claimingBatchIndex = (this.claimingBatchIndex + 1) % this.taskClaimingBatchesByType.length;
    return batch;
  }

  public get events(): Observable<TaskClaim> {
    return this.events$;
  }

  /**
   * Asks the next claim cycle to look for interactive tasks even when this node has only
   * the capacity reserved for them left, for example because a claim nudge arrived.
   */
  public requestInteractiveProbe() {
    this.interactiveProbeRequested = true;
  }

  public async claimAvailableTasksIfCapacityIsAvailable(
    claimingOptions: Omit<OwnershipClaimingOpts, 'size' | 'taskTypes'>
  ): Promise<Result<ClaimOwnershipResult, FillPoolResult>> {
    const executionControl = this.getExecutionControlState();
    if (executionControl.paused) {
      this.logger.debug(
        `[Task Ownership]: Task Manager execution is paused by an operator; skipping claim cycle.`
      );
      return asErr(FillPoolResult.NoTasksClaimed);
    }

    if (this.getAvailableCapacity()) {
      const generalCapacity = this.getGeneralCapacity?.();
      // With only the reserve left, only interactive tasks can be claimed. They are rare, so
      // look for them every few seconds instead of on every poll.
      const interactiveOnly = generalCapacity !== undefined && generalCapacity <= 0;
      if (interactiveOnly) {
        const now = Date.now();
        if (
          !this.interactiveProbeRequested &&
          now - this.lastInteractiveProbe < INTERACTIVE_PROBE_INTERVAL
        ) {
          return asErr(FillPoolResult.NoAvailableWorkers);
        }
        this.interactiveProbeRequested = false;
        this.lastInteractiveProbe = now;
      }

      try {
        const opts: TaskClaimerOpts = {
          generalCapacity,
          interactiveOnly,
          getRunningKeyShards: this.getRunningKeyShards,
          lanes: this.claimLanes,
          fairClaiming: this.fairClaiming,
          batches: this.getClaimingBatches(),
          claimOwnershipUntil: claimingOptions.claimOwnershipUntil,
          taskStore: this.taskStore,
          events$: this.events$,
          getCapacity: this.getAvailableCapacity,
          definitions: this.definitions,
          taskMaxAttempts: this.taskMaxAttempts,
          // Merge the statically-excluded task types (config) with the
          // runtime paused task types so both are dropped from the claim.
          excludedTaskTypes: [...this.staticExcludedTaskTypes, ...executionControl.pausedTaskTypes],
          excludedTaskIds: this.staticExcludedTaskIds,
          logger: this.logger,
          taskPartitioner: this.taskPartitioner,
        };
        const result = await this.taskClaimer(opts);
        // There may be more interactive tasks waiting than the reserve had room for, so look
        // again on the next cycle instead of waiting out the interval. This ends by itself, when
        // a probe finds nothing or the reserve is full.
        if (interactiveOnly && result.docs.length > 0) {
          this.interactiveProbeRequested = true;
        }
        return asOk(result);
      } catch (err) {
        throw err;
      }
    }
    this.logger.debug(
      `[Task Ownership]: Task Manager has skipped Claiming Ownership of available tasks at it has ran out Available Workers.`
    );
    return asErr(FillPoolResult.NoAvailableWorkers);
  }
}

export function isLimited(
  batch: TaskClaimingBatch<BatchConcurrency.Limited | BatchConcurrency.Unlimited, unknown>
): batch is LimitedBatch {
  return batch.concurrency === BatchConcurrency.Limited;
}

export function asLimited(tasksType: string): LimitedBatch {
  return {
    concurrency: BatchConcurrency.Limited,
    tasksTypes: tasksType,
  };
}

export function asUnlimited(tasksTypes: Set<string>): UnlimitedBatch {
  return {
    concurrency: BatchConcurrency.Unlimited,
    tasksTypes,
  };
}
