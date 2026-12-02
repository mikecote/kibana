/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { KibanaRequest } from '@kbn/core/server';
import type { Logger } from '@kbn/logging';
import type { RemoteHostExit, RemoteHostUsage } from '@kbn/core-remote-server';
import type {
  SerializedWorkerTaskInstance,
  WorkerTaskRoot,
  WorkerTaskRunRequest,
  WorkerTaskRunResult,
} from '@kbn/task-manager-worker';
import type { CancellableTask, ConcreteTaskInstance, RunResult } from '../task';
import { workerTaskCredentials } from '../task_hosts/credentials';
import type { HostLease, TaskHosts } from '../task_hosts/task_hosts';
import { registerTaskRunScope, type TaskRunScope } from '../task_hosts/task_run_scope';
import {
  createRetryableError,
  createTaskRunError,
  TaskErrorSource,
  throwUnrecoverableError,
} from './errors';

const DEFAULT_SAMPLE_INTERVAL_MS = 1000;
const EXIT_GRACE_MS = 1000;

export interface WorkerTaskRunnerOpts {
  hosts: TaskHosts;
  logger: Logger;
  graphId: string;
  tasksPerHost?: number;
  taskInstance: ConcreteTaskInstance;
  fakeRequest: KibanaRequest;
  signal: AbortSignal;
  executionUuid: string;
  setCustomTaskRunEventFields: (fields: Record<string, unknown>) => void;
  /** How often usage is sampled during the run. A killed host keeps its last sample. */
  sampleIntervalMs?: number;
}

/** What `TaskManagerRunner` hands over when a run is routed to a host. */
export interface WorkerTaskRunContext {
  worker: { graphId: string; tasksPerHost?: number };
  taskInstance: ConcreteTaskInstance;
  fakeRequest: KibanaRequest;
  signal: AbortSignal;
  executionUuid: string;
  setCustomTaskRunEventFields: (fields: Record<string, unknown>) => void;
}

export type WorkerTaskRunnerFactory = (context: WorkerTaskRunContext) => CancellableTask;

type HostEnd = 'running' | 'returned' | 'killed' | 'oom' | 'crashed' | 'closed';

/**
 * Runs a task in a host that Task Manager owns, in place of `definition.createTaskRunner`. The
 * task starts and ends in the host; capability calls come back to main through the scope this
 * runner opens. Everything else about the task, claiming, timing out, retrying and rescheduling,
 * stays with `TaskManagerRunner`.
 */
export class WorkerTaskRunner implements CancellableTask {
  private lease?: HostLease;
  private scopeId?: string;
  private cancelled = false;
  /** Set once the run is over, so a sample still in flight cannot overwrite how it ended. */
  private ended = false;
  private taskFields: Record<string, unknown> = {};
  private usage: RemoteHostUsage = {};

  constructor(private readonly opts: WorkerTaskRunnerOpts) {}

  public async run(): Promise<RunResult> {
    const { hosts, graphId, tasksPerHost, taskInstance, fakeRequest, signal } = this.opts;
    const lease = await hosts.acquire(graphId, taskInstance.taskType, tasksPerHost);
    this.lease = lease;
    let timer: NodeJS.Timeout | undefined;
    let onTerminated: (() => void) | undefined;
    try {
      if (this.cancelled) throw this.cancelledError();
      const credentials =
        lease.mode === 'in_process' ? undefined : workerTaskCredentials(fakeRequest);
      const scope: TaskRunScope = {
        taskInstance,
        fakeRequest,
        signal,
        setCustomTaskRunEventFields: (fields) => {
          this.taskFields = { ...fields };
          this.publish('running');
        },
      };
      const scopeId = lease.openScope(registerTaskRunScope(scope));
      this.scopeId = scopeId;
      const request: WorkerTaskRunRequest = {
        scopeId,
        taskType: taskInstance.taskType,
        executionUuid: this.opts.executionUuid,
        taskInstance: serializeTaskInstance(taskInstance),
        ...(credentials ? { credentials } : {}),
      };
      this.publish('running');
      timer = setInterval(
        () => void this.sample('running'),
        this.opts.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
      );
      timer.unref?.();
      // A host that ends mid-run already fails calls in flight; this makes that a hard guarantee.
      const hostEnded = new Promise<never>((_resolve, reject) => {
        onTerminated = () => reject(new Error('The task host ended'));
        if (lease.terminated.aborted) onTerminated();
        else lease.terminated.addEventListener('abort', onTerminated, { once: true });
      });
      const result = await Promise.race([
        (lease.root as WorkerTaskRoot).runTask(request),
        hostEnded,
      ]);
      this.ended = true;
      await this.sample('returned');
      return this.toRunResult(result);
    } catch (error) {
      this.ended = true;
      const exit = await this.hostExit(lease);
      await this.sample(exit && exit.reason !== 'closed' ? exit.reason : 'returned');
      if (this.cancelled) throw this.cancelledError();
      if (exit && exit.reason !== 'closed') {
        const detail = exit.detail ? `: ${exit.detail}` : '';
        throw createTaskRunError(
          new Error(`The task host ended during the run (${exit.reason}${detail})`, {
            cause: error,
          }),
          TaskErrorSource.FRAMEWORK
        );
      }
      throw error;
    } finally {
      if (timer) clearInterval(timer);
      if (onTerminated) lease.terminated.removeEventListener('abort', onTerminated);
      await lease.release();
    }
  }

  /**
   * Kills the host when the run has it to itself. In `in_process` mode, and when other runs share
   * the host, it asks the root to stop the run instead, so the neighbours carry on.
   */
  public async cancel(): Promise<void> {
    this.cancelled = true;
    const lease = this.lease;
    if (!lease) return;
    if (lease.mode !== 'in_process' && lease.occupants() === 1) {
      await lease.kill(this.cancelledError());
      return;
    }
    if (this.scopeId) await (lease.root as WorkerTaskRoot).cancelTask(this.scopeId);
  }

  /**
   * Why the host ended. The transport closes a moment before the launcher records the exit, so a
   * host whose transport is gone gets a short grace period to report.
   */
  private async hostExit(lease: HostLease): Promise<RemoteHostExit | undefined> {
    for (
      let waited = 0;
      waited < EXIT_GRACE_MS && !lease.exit() && lease.terminated.aborted;
      waited += 10
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return lease.exit();
  }

  private cancelledError(): Error {
    return createTaskRunError(
      new Error(`Task ${this.opts.taskInstance.id} was cancelled`),
      TaskErrorSource.FRAMEWORK
    );
  }

  /** Reads usage and puts it on the `task-run` event next to the task's own fields. */
  private async sample(end: HostEnd): Promise<void> {
    const { lease } = this;
    if (!lease) return;
    try {
      this.usage = await lease.usage();
    } catch (error) {
      this.opts.logger.debug(`Reading usage of task host ${lease.hostId} failed: ${error.message}`);
    }
    this.publish(end);
  }

  private publish(end: HostEnd): void {
    const { lease, usage } = this;
    if (!lease || (this.ended && end === 'running')) return;
    this.opts.setCustomTaskRunEventFields({
      ...this.taskFields,
      worker: {
        mode: lease.mode,
        host_id: lease.hostId,
        host_origin: lease.origin,
        host_spawn_ms: lease.spawnMs,
        runs_on_host: lease.occupants(),
        host_end: end,
        ...(usage.cpuUserUs !== undefined ? { cpu_user_ms: usage.cpuUserUs / 1000 } : {}),
        ...(usage.cpuSystemUs !== undefined ? { cpu_system_ms: usage.cpuSystemUs / 1000 } : {}),
        ...(usage.maxRssBytes !== undefined ? { max_rss_bytes: usage.maxRssBytes } : {}),
        ...(usage.rssBytes !== undefined ? { rss_bytes: usage.rssBytes } : {}),
        ...(usage.heapUsedBytes !== undefined ? { heap_used_bytes: usage.heapUsedBytes } : {}),
        ...(usage.heapSizeLimitBytes !== undefined
          ? { heap_size_limit_bytes: usage.heapSizeLimitBytes }
          : {}),
      },
    });
  }

  /** Rebuilds what `processResult` expects from the JSON the host returned. */
  private toRunResult(result: WorkerTaskRunResult): RunResult {
    const state = result.state ?? this.opts.taskInstance.state;
    if ('error' in result) {
      const { message, stack, source, unrecoverable, retryAt } = result.error;
      const error = createTaskRunError(
        new Error(message),
        source === 'user' ? TaskErrorSource.USER : TaskErrorSource.FRAMEWORK
      );
      if (stack) error.stack = stack;
      if (unrecoverable) throwUnrecoverableError(error);
      return {
        state,
        error: retryAt ? createRetryableError(error, new Date(retryAt)) : error,
      };
    }
    return {
      state,
      ...(result.shouldDeleteTask ? { shouldDeleteTask: true } : {}),
      ...(result.schedule
        ? { schedule: result.schedule as never }
        : result.runAt
        ? { runAt: new Date(result.runAt) }
        : {}),
    } as RunResult;
  }
}

const serializeTaskInstance = (task: ConcreteTaskInstance): SerializedWorkerTaskInstance => ({
  id: task.id,
  taskType: task.taskType,
  params: task.params,
  state: task.state,
  attempts: task.attempts,
  scheduledAt: task.scheduledAt.toISOString(),
  startedAt: task.startedAt ? task.startedAt.toISOString() : null,
  runAt: task.runAt.toISOString(),
  retryAt: task.retryAt ? task.retryAt.toISOString() : null,
  ...(task.schedule ? { schedule: task.schedule } : {}),
});
