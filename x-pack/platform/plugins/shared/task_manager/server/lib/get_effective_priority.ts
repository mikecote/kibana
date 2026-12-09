/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { ConcreteTaskInstance } from '../task';
import { TaskPriority } from '../task';
import type { TaskTypeDictionary } from '../task_type_dictionary';

type PriorityFields = Pick<ConcreteTaskInstance, 'taskType' | 'priority'>;

/**
 * Effective priority of a task: the instance override, then the task type's priority, then Standard.
 * The claim query sorts with the same rule (see getClaimSort).
 */
export function getEffectivePriority(
  task: PriorityFields,
  definitions: TaskTypeDictionary
): TaskPriority {
  return task.priority ?? definitions.get(task.taskType)?.priority ?? TaskPriority.Standard;
}

/**
 * Interactive tasks are the ones a user is waiting on. They may use the capacity reserved for them.
 */
export function isInteractivePriority(priority: TaskPriority | undefined): boolean {
  return priority != null && priority >= TaskPriority.UserInteractive;
}

export function isInteractiveTask(task: PriorityFields, definitions: TaskTypeDictionary): boolean {
  return isInteractivePriority(getEffectivePriority(task, definitions));
}

/**
 * Task types that are interactive unless an instance overrides the priority.
 */
export function getInteractiveTaskTypes(definitions: TaskTypeDictionary): string[] {
  return definitions
    .getAllDefinitions()
    .filter((definition) => isInteractivePriority(definition.priority))
    .map((definition) => definition.type);
}
