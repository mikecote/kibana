/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { inject } from 'inversify';
import { remotable } from '@kbn/core-remote-common';
import type {
  WorkerTaskRoot,
  WorkerTaskRunRequest,
  WorkerTaskRunResult,
} from '@kbn/task-manager-worker';
import {
  type WorkflowControlApi,
  WorkflowControlToken,
  type WorkflowExecutorApi,
  WorkflowExecutorToken,
} from './tokens';

/**
 * Runs a workflow task from start to end in the host. Everything that has to happen on main
 * before the engine loop happens inside `openRun`, and everything after it inside `closeRun`.
 * The engine loop itself is the same executor that ran it before the task started here.
 */
@remotable()
export class WorkflowTaskRoot implements WorkerTaskRoot {
  /** Cancels that arrive before the run is under way. */
  private readonly cancelled = new Set<string>();

  constructor(
    @inject(WorkflowExecutorToken) private readonly executor: WorkflowExecutorApi,
    @inject(WorkflowControlToken) private readonly control: WorkflowControlApi
  ) {}

  async runTask(request: WorkerTaskRunRequest): Promise<WorkerTaskRunResult> {
    const { scopeId, credentials } = request;
    try {
      const opened = await this.control.openRun(scopeId);
      if ('done' in opened) return completion(opened.done);
      // The main side waits for `closeRun`, so a cancelled run still reports its end.
      let end: Parameters<WorkflowControlApi['closeRun']>[1];
      if (this.cancelled.has(scopeId)) {
        end = { error: { message: 'The workflow task was cancelled' } };
      } else {
        try {
          end = { outcome: await this.executor.run({ ...opened.start, scopeId, credentials }) };
        } catch (error) {
          end = {
            error: {
              message: messageOf(error),
              stack: error instanceof Error ? error.stack : undefined,
            },
          };
        }
      }
      return completion(await this.control.closeRun(scopeId, end));
    } catch (error) {
      return {
        error: {
          message: messageOf(error),
          stack: error instanceof Error ? error.stack : undefined,
          source: 'framework',
        },
      };
    } finally {
      this.cancelled.delete(scopeId);
    }
  }

  async cancelTask(scopeId: string): Promise<void> {
    this.cancelled.add(scopeId);
    await this.executor.cancel(scopeId, 'task_manager');
  }
}

const completion = ({
  shouldDeleteTask,
  runAt,
}: {
  shouldDeleteTask?: boolean;
  runAt?: string;
}): WorkerTaskRunResult => ({
  state: {},
  ...(shouldDeleteTask ? { shouldDeleteTask: true } : {}),
  ...(runAt ? { runAt } : {}),
});

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
