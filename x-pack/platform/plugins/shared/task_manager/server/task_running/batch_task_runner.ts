/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/* eslint-disable max-classes-per-file */

/*
 * Runs several tasks of one type in a single run of the task type's batch runner.
 *
 * A TaskManagerRunner still exists for every task in the batch, and keeps doing everything that
 * is per task: checking the state and credentials, building the fake request, extending retryAt
 * of long runs, saving the result, and the task run events. The only thing it hands over is
 * the work itself: its task is a stand-in that waits for the batch to produce the result for it.
 * The pool sees the batch as one runner, so a batch takes one slot however many tasks it has.
 */

import { v4 as uuidv4 } from 'uuid';
import type {
  AnyRunResult,
  BatchRunResults,
  CancellableTask,
  RunContext,
  TaskDefinition,
} from '../task';
import type { Result } from '../lib/result_type';
import { asOk } from '../lib/result_type';
import type { SuccessfulRunResult, FailedRunResult } from '../task';
import type { TaskTypeDictionary } from '../task_type_dictionary';
import type { BatchMemberCoordinator, RunningKeyShard, TaskManagerRunner } from './task_runner';

// Tasks that failed before are run on their own, so a task that makes its batch fail can't keep
// failing tasks that have nothing to do with it. A claimed task's first attempt is 1.
const MAX_ATTEMPTS_TO_BATCH = 1;

interface Member {
  context: RunContext;
  resolve: (result: AnyRunResult) => void;
  reject: (error: unknown) => void;
}

/**
 * Starts the batch once every task has either reached the point where it hands over its work or
 * dropped out early (for example because its state was invalid), and gives each task its result.
 */
export class BatchCoordinator implements BatchMemberCoordinator {
  private readonly members = new Map<string, Member>();
  private readonly droppedOut = new Set<string>();
  private readonly abortController = new AbortController();
  private batchTask?: { cancel?: () => Promise<void> };
  private started = false;
  private cancelled = false;

  constructor(
    private readonly definition: TaskDefinition,
    private readonly size: number
  ) {}

  public createMemberTask(context: RunContext): CancellableTask {
    const id = context.taskInstance.id;
    return {
      run: () =>
        new Promise<AnyRunResult>((resolve, reject) => {
          this.members.set(id, { context, resolve, reject });
          this.startWhenReady();
        }),
      // cancelling one task cancels the batch, as they share one run
      cancel: () => this.cancel(),
    };
  }

  /**
   * A runner finished without handing over its work, so the batch doesn't wait for it.
   */
  public dropOut(id: string) {
    if (this.members.has(id)) return;
    this.droppedOut.add(id);
    this.startWhenReady();
  }

  private startWhenReady() {
    if (this.started || this.members.size + this.droppedOut.size < this.size) return;
    this.started = true;
    if (this.members.size === 0) return;
    this.start();
  }

  private start() {
    const members = [...this.members.entries()];
    const failAll = (error: unknown) => members.forEach(([, member]) => member.reject(error));

    if (this.cancelled) {
      failAll(new Error('The batch was cancelled before it started'));
      return;
    }

    let results: Promise<BatchRunResults>;
    try {
      const batchTask = this.definition.createBatchTaskRunner!({
        tasks: members.map(([, member]) => member.context),
        signal: this.abortController.signal,
      });
      this.batchTask = batchTask;
      results = batchTask.run();
    } catch (error) {
      failAll(error);
      return;
    }

    results.then(
      (byTaskId) => {
        for (const [id, member] of members) {
          if (byTaskId != null && Object.prototype.hasOwnProperty.call(byTaskId, id)) {
            member.resolve(byTaskId[id]);
          } else {
            member.reject(new Error(`The batch run returned no result for task ${id}`));
          }
        }
      },
      (error) => failAll(error)
    );
  }

  public async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.abortController.abort();
    await this.batchTask?.cancel?.();
  }
}

/**
 * Runs the tasks of a batch as one entry of the task pool.
 */
export class BatchTaskRunner {
  public readonly id: string;
  private readonly coordinator: BatchCoordinator;

  constructor(
    private readonly runners: TaskManagerRunner[],
    public readonly definition: TaskDefinition
  ) {
    this.id = `batch:${uuidv4()}`;
    this.coordinator = new BatchCoordinator(definition, runners.length);
    for (const runner of runners) runner.joinBatch(this.coordinator);
  }

  public get taskExecutionId() {
    return this.id;
  }

  public get memberIds() {
    return this.runners.map((runner) => runner.id);
  }

  public get taskType() {
    return this.definition.type;
  }

  // TaskRunner: a batch is one entry in the pool
  public get cost(): number {
    return this.definition.batch?.cost ?? this.definition.cost;
  }

  public get isInteractive() {
    return this.runners[0].isInteractive;
  }

  public get keyShard(): RunningKeyShard | undefined {
    return this.runners[0].keyShard;
  }

  public get stage() {
    return this.runners[0].stage;
  }

  public get startedAt() {
    return this.runners[0].startedAt;
  }

  public get expiration() {
    return new Date(Math.min(...this.runners.map((runner) => runner.expiration.getTime())));
  }

  public get isExpired() {
    return this.runners.some((runner) => runner.isExpired);
  }

  public get isAdHocTaskAndOutOfAttempts() {
    return false;
  }

  public isSameTask(executionId: string) {
    return this.runners.some((runner) => runner.isSameTask(executionId));
  }

  public toString() {
    return `batch of ${this.runners.length} ${this.definition.type} tasks`;
  }

  public async removeTask() {
    // tasks that need removing don't get batched
  }

  public async markTaskAsRunning(): Promise<boolean> {
    const marked = await Promise.all(this.runners.map((runner) => runner.markTaskAsRunning()));
    return marked.every(Boolean);
  }

  public async run(): Promise<Result<SuccessfulRunResult, FailedRunResult>> {
    await Promise.allSettled(
      this.runners.map((runner) => runner.run().finally(() => this.coordinator.dropOut(runner.id)))
    );
    return asOk({ state: {} });
  }

  public async cancel() {
    await Promise.allSettled(this.runners.map((runner) => runner.cancel()));
    await this.coordinator.cancel();
  }
}

/**
 * Groups runners of the tasks that were claimed into batches, for the task types that allow it.
 * A batch only holds tasks that would be treated the same by the pool and by their limits: one
 * task type, one concurrency key shard, interactive or not. A first attempt always runs in a batch,
 * even alone, because the claimer charged it the cost of a batch. Tasks that failed before run on
 * their own.
 */
export function planBatches(
  runners: TaskManagerRunner[],
  definitions: TaskTypeDictionary
): Array<TaskManagerRunner | BatchTaskRunner> {
  const planned: Array<TaskManagerRunner | BatchTaskRunner> = [];
  const groups = new Map<string, TaskManagerRunner[]>();

  for (const runner of runners) {
    const definition = definitions.get(runner.taskType);
    if (!definition?.batch || runner.attempts > MAX_ATTEMPTS_TO_BATCH) {
      planned.push(runner);
      continue;
    }
    const key = `${runner.taskType}|${runner.keyShard?.id ?? ''}|${runner.isInteractive}`;
    const group = groups.get(key);
    if (group) group.push(runner);
    else groups.set(key, [runner]);
  }

  for (const group of groups.values()) {
    const definition = definitions.get(group[0].taskType)!;
    const { maxSize } = definition.batch!;
    for (let i = 0; i < group.length; i += maxSize) {
      const members = group.slice(i, i + maxSize);
      planned.push(new BatchTaskRunner(members, definition));
    }
  }

  return planned;
}
