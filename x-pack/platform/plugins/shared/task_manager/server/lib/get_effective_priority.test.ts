/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { TaskPriority } from '../task';
import { TaskTypeDictionary } from '../task_type_dictionary';
import { mockLogger } from '../test_utils';
import {
  getEffectivePriority,
  getInteractiveTaskTypes,
  isInteractivePriority,
  isInteractiveTask,
} from './get_effective_priority';

const definitions = new TaskTypeDictionary(mockLogger());
definitions.registerTaskDefinitions({
  plain: { title: 'plain', createTaskRunner: jest.fn() },
  urgent: {
    title: 'urgent',
    priority: TaskPriority.UserInteractive,
    createTaskRunner: jest.fn(),
  },
  background: { title: 'background', priority: TaskPriority.Low, createTaskRunner: jest.fn() },
});

describe('getEffectivePriority', () => {
  test('is Standard when neither the instance nor the type say otherwise', () => {
    expect(getEffectivePriority({ taskType: 'plain' }, definitions)).toBe(TaskPriority.Standard);
    expect(getEffectivePriority({ taskType: 'unknown' }, definitions)).toBe(TaskPriority.Standard);
  });

  test('uses the priority of the task type', () => {
    expect(getEffectivePriority({ taskType: 'urgent' }, definitions)).toBe(
      TaskPriority.UserInteractive
    );
  });

  test('prefers the priority of the instance over the one of the type', () => {
    expect(
      getEffectivePriority(
        { taskType: 'plain', priority: TaskPriority.UserInteractive },
        definitions
      )
    ).toBe(TaskPriority.UserInteractive);
    expect(
      getEffectivePriority({ taskType: 'urgent', priority: TaskPriority.Low }, definitions)
    ).toBe(TaskPriority.Low);
  });
});

describe('interactive tasks', () => {
  test('are the ones with at least the UserInteractive priority', () => {
    expect(isInteractivePriority(TaskPriority.UserInteractive)).toBe(true);
    expect(isInteractivePriority(TaskPriority.Standard)).toBe(false);
    expect(isInteractivePriority(undefined)).toBe(false);
  });

  test('follow the instance override, both ways', () => {
    expect(isInteractiveTask({ taskType: 'urgent' }, definitions)).toBe(true);
    expect(isInteractiveTask({ taskType: 'urgent', priority: TaskPriority.Low }, definitions)).toBe(
      false
    );
    expect(
      isInteractiveTask({ taskType: 'plain', priority: TaskPriority.UserInteractive }, definitions)
    ).toBe(true);
  });

  test('only task types that are interactive by definition are listed for the query', () => {
    // instances that override the priority are found through the task.priority range of the query
    expect(getInteractiveTaskTypes(definitions)).toEqual(['urgent']);
  });
});
