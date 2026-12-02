/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { createToken } from '@kbn/core-di';

/**
 * Declared on a task definition. `createTaskRunner` stays and serves the runs that are not
 * routed to a host.
 */
export interface WorkerTaskDefinition {
  /** The `core.remote.register({ id })` graph whose root runs this task type. */
  graphId: string;
  /** Tasks of this type one host may run at once. Defaults to 1. Configuration overrides it. */
  tasksPerHost?: number;
}

/** The claimed task as plain JSON: dates are ISO strings. */
export interface SerializedWorkerTaskInstance {
  id: string;
  taskType: string;
  params: Record<string, unknown>;
  state: Record<string, unknown>;
  attempts: number;
  scheduledAt: string;
  startedAt: string | null;
  runAt: string;
  retryAt: string | null;
  schedule?: unknown;
}

/** What a host needs to open its own Elasticsearch clients. Absent in `in_process` mode. */
export interface WorkerTaskCredentials {
  node: string;
  internalHeaders: Record<string, string>;
  userHeaders: Record<string, string>;
}

export interface WorkerTaskRunRequest {
  /** Names the scope Task Manager opened on main for this run. */
  scopeId: string;
  taskType: string;
  executionUuid: string;
  taskInstance: SerializedWorkerTaskInstance;
  /** Absent in `in_process` mode, which uses Core's own clients. */
  credentials?: WorkerTaskCredentials;
}

export interface WorkerTaskRunError {
  message: string;
  stack?: string;
  /** Whether the failure is the user's or the framework's. */
  source: 'user' | 'framework';
  /** The task is not retried. */
  unrecoverable?: boolean;
  /** ISO date of the next attempt. */
  retryAt?: string;
}

export type WorkerTaskRunResult =
  | {
      state?: Record<string, unknown>;
      /** ISO date of the next run. */
      runAt?: string;
      schedule?: unknown;
      shouldDeleteTask?: boolean;
    }
  | { error: WorkerTaskRunError; state?: Record<string, unknown> };

/** What a graph root implements so Task Manager can run tasks on it. */
export interface WorkerTaskRoot {
  runTask(request: WorkerTaskRunRequest): Promise<WorkerTaskRunResult>;
  /**
   * Graceful stop. Task Manager calls it when it cannot kill the host: in `in_process` mode, or
   * when other runs share the host.
   */
  cancelTask(scopeId: string): Promise<void>;
}

/** Task Manager's capability on main, available to every worker task. */
export interface TaskRunHostApi {
  /** Adds fields to this run's `task-run` event, under `kibana.task.data`. */
  setCustomTaskRunEventFields(scopeId: string, fields: Record<string, unknown>): Promise<void>;
}

export const TaskRunHostToken = createToken<TaskRunHostApi>('taskManager.runHost');
