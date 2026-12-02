/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

export type {
  SerializedWorkerTaskInstance,
  WorkerTaskCredentials,
  WorkerTaskDefinition,
  WorkerTaskRoot,
  WorkerTaskRunRequest,
  WorkerTaskRunResult,
  WorkerTaskRunError,
  TaskRunHostApi,
} from './src/contract';
import { createToken } from '@kbn/core-di';
import type { TaskRunHostApi } from './src/contract';

/**
 * Declared here, not re-exported, because the remote bundle build reads a token's id statically
 * from the module that creates it.
 */
export const TaskRunHostToken = createToken<TaskRunHostApi>('taskManager.runHost');
