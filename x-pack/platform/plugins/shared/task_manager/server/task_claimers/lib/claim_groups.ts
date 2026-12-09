/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ConcreteTaskInstance } from '../../task';

type GroupFields = Pick<ConcreteTaskInstance, 'taskType' | 'fairnessKey' | 'concurrency'>;

// A task's fairness group, prefixed by where the key came from so keys of different kinds
// can't collide and a group can be turned back into an exact query.
export function getTaskGroup(task: GroupFields): string {
  if (task.fairnessKey) return `f:${task.fairnessKey}`;
  if (task.concurrency) return `c:${task.concurrency.key}`;
  return `t:${task.taskType}`;
}
