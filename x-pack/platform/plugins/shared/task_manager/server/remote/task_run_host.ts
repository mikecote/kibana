/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ScopeLookup } from '@kbn/core-remote-server';
import type { TaskRunHostApi } from '@kbn/task-manager-worker';
import { getTaskRunScope } from '../task_hosts/task_run_scope';

/** The `taskManager.runHost` capability. Every method takes the `scopeId` of the run first. */
export class TaskRunHost implements TaskRunHostApi {
  constructor(private readonly scopes: ScopeLookup) {}

  async setCustomTaskRunEventFields(
    scopeId: string,
    fields: Record<string, unknown>
  ): Promise<void> {
    getTaskRunScope(this.scopes.get(scopeId)).setCustomTaskRunEventFields(fields);
  }
}
