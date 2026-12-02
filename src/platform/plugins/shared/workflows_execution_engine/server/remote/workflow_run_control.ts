/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { KibanaRequest, Logger } from '@kbn/core/server';
import type { ScopeFactsWriter, ScopeLookup } from '@kbn/core-remote-server';
import { type ConcreteTaskInstance, getTaskRunScope } from '@kbn/task-manager-plugin/server';
import type { PreparedRemoteRun } from './prepare_remote_run';
import type {
  WorkflowOpenedRun,
  WorkflowRunEnd,
  WorkflowRunOutcome,
  WorkflowTaskCompletion,
} from './tokens';
import type { RemoteWorkflowExecution } from '../execution_functions/execute_workflow_remotely';
import type { StepDependencyPlan } from '../workflow_context_manager/step_dependency_plan';

/**
 * The main-side half of a workflow task run: everything the task runner does before and after the
 * engine loop. `executeRemote` is where the run would be dispatched; here it hands the host what
 * it needs and waits for the host to report how the loop ended.
 */
export interface WorkflowTaskBodyInput {
  taskInstance: ConcreteTaskInstance;
  fakeRequest: KibanaRequest;
  setCustomTaskRunEventFields: (fields: Record<string, unknown>) => void;
  taskAbortController: AbortController;
  /** Where the run is dispatched. Absent when the engine loop runs on main. */
  executeRemote?: RemoteWorkflowExecution;
}

/** What a task body returns, in Task Manager's terms. */
export type WorkflowTaskBodyResult = void | {
  state?: Record<string, unknown>;
  runAt?: Date;
  shouldDeleteTask?: boolean;
};

/** The body as the control runs it: the host is always there to dispatch to. */
export type WorkflowTaskBody = (
  context: Omit<WorkflowTaskBodyInput, 'taskAbortController' | 'executeRemote'> & {
    signal: AbortSignal;
    executeRemote: RemoteWorkflowExecution;
  }
) => Promise<WorkflowTaskBodyResult>;

interface OpenRun {
  readonly ended: PromiseWithResolvers<WorkflowRunOutcome>;
  readonly completed: Promise<WorkflowTaskCompletion>;
}

/**
 * Runs the main-side half of a task run between the host's `openRun` and `closeRun` calls.
 *
 * The existing task body runs unchanged on main: license check, interrupted-run recovery, the
 * access check, queued and event-driven handling, the start barrier, the service-account identity
 * wrapper, the post-execution loop and the task's event fields. It stays suspended at the point
 * where it used to dispatch to a worker while the host runs the engine loop, and carries on when
 * the host calls `closeRun`.
 */
export class WorkflowRunControl {
  private readonly runs = new Map<string, OpenRun>();

  constructor(
    private readonly deps: {
      scopes: ScopeLookup;
      facts: ScopeFactsWriter;
      logger: Logger;
      /** The task body for each worker task type. */
      bodies: Readonly<Record<string, WorkflowTaskBody>>;
      /** Reads the persisted execution and works out the scope facts and the host's start payload. */
      prepare(input: {
        request: KibanaRequest;
        workflowRunId: string;
        spaceId: string;
        dependencyPlan: StepDependencyPlan;
      }): Promise<PreparedRemoteRun>;
    }
  ) {}

  async openRun(scopeId: string): Promise<WorkflowOpenedRun> {
    const { scopes, facts, bodies, prepare, logger } = this.deps;
    if (this.runs.has(scopeId)) throw new Error('This scope already has an open run');
    // The scope's state is the run's fake request; Task Manager's record sits beside it.
    const record = getTaskRunScope(scopes.get(scopeId));
    const { taskInstance } = record;
    const body = bodies[taskInstance.taskType];
    if (!body) throw new Error(`No workflow task body for task type "${taskInstance.taskType}"`);
    const { workflowRunId, spaceId } = taskInstance.params as {
      workflowRunId: string;
      spaceId: string;
    };

    const opened = Promise.withResolvers<WorkflowOpenedRun>();
    const ended = Promise.withResolvers<WorkflowRunOutcome>();
    // The scope ends when the host does, however it ends. A run still waiting on the host then
    // fails, and the body's own failure handling runs on main, which includes the exhausted-attempt
    // handling a host that died on the last attempt cannot do for itself.
    const hostLost = scopes.getAbortSignal(scopeId);
    const onHostLost = () =>
      ended.reject(new Error('The workflow host ended before it reported an outcome'));
    hostLost.addEventListener('abort', onHostLost, { once: true });
    if (hostLost.aborted) onHostLost();

    const completed = body({
      taskInstance,
      fakeRequest: record.fakeRequest,
      signal: record.signal,
      setCustomTaskRunEventFields: record.setCustomTaskRunEventFields,
      executeRemote: async (request, _signal, dependencyPlan) => {
        const prepared = await prepare({ request, workflowRunId, spaceId, dependencyPlan });
        facts.setFacts(scopeId, prepared.scopeFacts);
        opened.resolve({ start: prepared.start });
        return ended.promise;
      },
    }).then(
      (completion) => {
        // The body finished without handing anything to the host: a queued run was handled, the
        // execution was already terminal, access was removed, and so on.
        const result: WorkflowTaskCompletion = {
          ...(completion?.shouldDeleteTask ? { shouldDeleteTask: true } : {}),
          ...(completion?.runAt ? { runAt: completion.runAt.toISOString() } : {}),
        };
        opened.resolve({ done: result });
        return result;
      },
      (error) => {
        opened.reject(error);
        throw error;
      }
    );
    const run: OpenRun = { ended, completed };
    this.runs.set(scopeId, run);
    completed
      .finally(() => {
        hostLost.removeEventListener('abort', onHostLost);
        if (this.runs.get(scopeId) === run) this.runs.delete(scopeId);
      })
      .catch((error) => {
        // `closeRun` reports the failure when the host is still there to hear it.
        logger.debug(
          `Workflow task body for ${workflowRunId} ended with an error: ${error.message}`
        );
      });
    return opened.promise;
  }

  async closeRun(scopeId: string, end: WorkflowRunEnd): Promise<WorkflowTaskCompletion> {
    const run = this.runs.get(scopeId);
    if (!run) throw new Error('This scope has no open run');
    if ('error' in end) {
      run.ended.reject(Object.assign(new Error(end.error.message), { stack: end.error.stack }));
    } else {
      run.ended.resolve(end.outcome);
    }
    return run.completed;
  }
}
