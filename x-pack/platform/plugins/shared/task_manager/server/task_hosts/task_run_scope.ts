/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { KibanaRequest } from '@kbn/core/server';
import type { ConcreteTaskInstance } from '../task';

/**
 * Task Manager's record of one worker task run on main. It is never serialized.
 *
 * The scope's own state, what `scopes.get(scopeId)` returns, is the run's fake request, as it is
 * for every other `@remotable` capability, so existing capabilities keep working unchanged. This
 * record sits beside it, keyed by that request. Plugins read it with `getTaskRunScope`.
 */
export interface TaskRunScope {
  taskInstance: ConcreteTaskInstance;
  fakeRequest: KibanaRequest;
  /** Aborts when Task Manager cancels the run. */
  signal: AbortSignal;
  /** Adds the task's own fields to the run's `task-run` event. */
  setCustomTaskRunEventFields(fields: Record<string, unknown>): void;
}

const records = new WeakMap<object, TaskRunScope>();

/** Associates the record with the run's fake request, which is the scope's state. */
export const registerTaskRunScope = (scope: TaskRunScope): KibanaRequest => {
  records.set(scope.fakeRequest, scope);
  return scope.fakeRequest;
};

/** The record for a scope's state, which is the run's fake request. */
export const getTaskRunScope = (scopeState: unknown): TaskRunScope => {
  const record = scopeState && typeof scopeState === 'object' ? records.get(scopeState) : undefined;
  if (!record) throw new Error('The scope does not belong to a worker task run');
  return record;
};
