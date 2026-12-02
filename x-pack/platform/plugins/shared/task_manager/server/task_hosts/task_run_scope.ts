/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { KibanaRequest } from '@kbn/core/server';
import type { ConcreteTaskInstance } from '../task';

/**
 * The record Task Manager opens on main for one worker task run, keyed by the run's `scopeId`.
 * It is never serialized. Plugins read it in their own capabilities with `scopes.get<TaskRunScope>`.
 */
export interface TaskRunScope {
  taskInstance: ConcreteTaskInstance;
  fakeRequest: KibanaRequest;
  /** Aborts when Task Manager cancels the run. */
  signal: AbortSignal;
  /** Adds the task's own fields to the run's `task-run` event. */
  setCustomTaskRunEventFields(fields: Record<string, unknown>): void;
}
