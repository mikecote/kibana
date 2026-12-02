/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { isMainThread, threadId } from 'node:worker_threads';
import { inject } from 'inversify';
import { remotable } from '@kbn/core-remote-common';
import {
  TaskRunHostToken,
  type TaskRunHostApi,
  type WorkerTaskRoot,
  type WorkerTaskRunRequest,
  type WorkerTaskRunResult,
} from '@kbn/task-manager-worker';

/**
 * What a run does is chosen by `params.behavior`, so one graph covers the cases the tests need.
 */
@remotable()
export class FixtureRoot implements WorkerTaskRoot {
  private readonly cancels = new Map<string, () => void>();

  constructor(@inject(TaskRunHostToken) private readonly host: TaskRunHostApi) {}

  async runTask(request: WorkerTaskRunRequest): Promise<WorkerTaskRunResult> {
    const { scopeId, taskInstance } = request;
    const behavior = String(taskInstance.params.behavior ?? 'ok');
    switch (behavior) {
      case 'user-error':
        return {
          error: { message: 'the user did a thing', source: 'user' },
          state: { failed: true },
        };
      case 'unrecoverable':
        return { error: { message: 'cannot recover', source: 'framework', unrecoverable: true } };
      case 'retry':
        return {
          error: {
            message: 'try again later',
            source: 'framework',
            retryAt: '2030-01-01T00:00:00.000Z',
          },
        };
      case 'exit':
        process.exit(3);
        break;
      case 'spin':
        // A synchronous loop: only a kill can stop it.
        for (;;);
      case 'wait': {
        // Waits until `cancelTask` asks it to stop, then ends the run cooperatively.
        await new Promise<void>((resolve) => this.cancels.set(scopeId, resolve));
        return { state: { cancelled: true, scopeId } };
      }
      default:
        break;
    }
    await this.host.setCustomTaskRunEventFields(scopeId, { fixture: 'ran' });
    return {
      state: {
        ...taskInstance.state,
        ran: true,
        taskId: taskInstance.id,
        isMainThread,
        threadId,
        hadCredentials: request.credentials !== undefined,
      },
      ...(taskInstance.params.runAt ? { runAt: String(taskInstance.params.runAt) } : {}),
    };
  }

  async cancelTask(scopeId: string): Promise<void> {
    this.cancels.get(scopeId)?.();
    this.cancels.delete(scopeId);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    for (const resolve of this.cancels.values()) resolve();
    this.cancels.clear();
  }
}
