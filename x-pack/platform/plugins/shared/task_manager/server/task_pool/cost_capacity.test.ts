/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { loggingSystemMock } from '@kbn/core/server/mocks';
import { of, Subject } from 'rxjs';
import { TaskCost } from '../task';
import { CostCapacity } from './cost_capacity';
import { mockTask } from './test_utils';

const logger = loggingSystemMock.create().get();

describe('CostCapacity', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  test('capacity responds to changes from capacity$ observable', () => {
    const capacity$ = new Subject<number>();
    const pool = new CostCapacity({ capacity$, logger });

    expect(pool.capacity).toBe(10);

    capacity$.next(20);
    expect(pool.capacity).toBe(40);

    capacity$.next(16);
    expect(pool.capacity).toBe(32);

    expect(logger.debug).toHaveBeenCalledTimes(2);
    expect(logger.debug).toHaveBeenNthCalledWith(
      1,
      `Task pool now using 40 as the max allowed cost which is based on a capacity of 20`
    );
    expect(logger.debug).toHaveBeenNthCalledWith(
      2,
      `Task pool now using 32 as the max allowed cost which is based on a capacity of 16`
    );
  });

  test('usedCapacity returns the sum of costs of tasks in the pool', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = new Map([
      ['1', { ...mockTask() }],
      ['2', { ...mockTask({}, { cost: TaskCost.Tiny }) }],
      ['3', { ...mockTask() }],
    ]);

    expect(pool.usedCapacity(tasksInPool)).toBe(5);
  });

  test('usedCapacityPercentage returns the percentage of capacity used based on cost of tasks in the pool', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = new Map([
      ['1', { ...mockTask() }],
      ['2', { ...mockTask({}, { cost: TaskCost.Tiny }) }],
      ['3', { ...mockTask() }],
    ]);

    expect(pool.usedCapacityPercentage(tasksInPool)).toBe(25);
  });

  test('usedCapacityByType returns the sum of of costs of tasks of specified type in the pool', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = [
      { ...mockTask({}, { type: 'type1' }) },
      { ...mockTask({}, { type: 'type1', cost: TaskCost.Tiny }) },
      { ...mockTask({}, { type: 'type2' }) },
    ];

    expect(pool.getUsedCapacityByType(tasksInPool, 'type1')).toBe(3);
    expect(pool.getUsedCapacityByType(tasksInPool, 'type2')).toBe(2);
    expect(pool.getUsedCapacityByType(tasksInPool, 'type3')).toBe(0);
  });

  test('availableCapacity returns the full available capacity when no task type is defined', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = new Map([
      ['1', { ...mockTask() }],
      ['2', { ...mockTask({}, { cost: TaskCost.Tiny }) }],
      ['3', { ...mockTask() }],
    ]);

    expect(pool.availableCapacity(tasksInPool)).toBe(15);
  });

  test('availableCapacity returns the full available capacity when task type with no maxConcurrency is provided', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = new Map([
      ['1', { ...mockTask() }],
      ['2', { ...mockTask({}, { cost: TaskCost.Tiny }) }],
      ['3', { ...mockTask() }],
    ]);

    expect(
      pool.availableCapacity(tasksInPool, {
        type: 'type1',
        cost: TaskCost.Normal,
        createTaskRunner: jest.fn(),
        timeout: '5m',
      })
    ).toBe(15);
  });

  test('availableCapacity returns the available capacity for the task type when task type with maxConcurrency is provided', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = new Map([
      ['1', { ...mockTask({}, { type: 'type1' }) }],
      ['2', { ...mockTask({}, { cost: TaskCost.Tiny }) }],
      ['3', { ...mockTask() }],
    ]);

    expect(
      pool.availableCapacity(tasksInPool, {
        type: 'type1',
        maxConcurrency: 3,
        cost: TaskCost.Normal,
        createTaskRunner: jest.fn(),
        timeout: '5m',
      })
    ).toBe(4);
  });

  test('availableCapacity returns 0 for the task type when task type with maxConcurrency is 0', () => {
    const pool = new CostCapacity({ capacity$: of(10), logger });

    const tasksInPool = new Map([
      ['1', { ...mockTask({}, { type: 'type1' }) }],
      ['2', { ...mockTask({}, { cost: TaskCost.Tiny }) }],
      ['3', { ...mockTask() }],
    ]);

    expect(
      pool.availableCapacity(tasksInPool, {
        type: 'type1',
        maxConcurrency: 0,
        cost: TaskCost.Normal,
        createTaskRunner: jest.fn(),
        timeout: '5m',
      })
    ).toBe(0);
  });

  describe('determineTasksToRunBasedOnCapacity', () => {
    test('runs all tasks if there is capacity', () => {
      const pool = new CostCapacity({ capacity$: of(10), logger });
      const tasks = [{ ...mockTask() }, { ...mockTask() }, { ...mockTask() }];
      const [tasksToRun, leftoverTasks] = pool.determineTasksToRunBasedOnCapacity(tasks, 20);

      expect(tasksToRun).toEqual(tasks);
      expect(leftoverTasks).toEqual([]);
    });

    test('runs task in order until capacity is reached', () => {
      const pool = new CostCapacity({ capacity$: of(10), logger });
      const tasks = [
        { ...mockTask() },
        { ...mockTask() },
        { ...mockTask() },
        { ...mockTask({}, { cost: TaskCost.ExtraLarge }) },
        { ...mockTask({}, { cost: TaskCost.ExtraLarge }) },
        // technically have capacity for these tasks if we skip the previous task, but we're running
        // in order to avoid possibly starving large cost tasks
        { ...mockTask() },
        { ...mockTask() },
      ];
      const [tasksToRun, leftoverTasks] = pool.determineTasksToRunBasedOnCapacity(tasks, 20);

      expect(tasksToRun).toEqual([tasks[0], tasks[1], tasks[2], tasks[3]]);
      expect(leftoverTasks).toEqual([tasks[4], tasks[5], tasks[6]]);
    });

    test('does not run tasks if there is no capacity', () => {
      const pool = new CostCapacity({ capacity$: of(10), logger });
      const tasks = [{ ...mockTask() }, { ...mockTask() }, { ...mockTask() }];
      const [tasksToRun, leftoverTasks] = pool.determineTasksToRunBasedOnCapacity(tasks, 1);

      expect(tasksToRun).toEqual([]);
      expect(leftoverTasks).toEqual(tasks);
    });
  });

  describe('interactive reserve', () => {
    const interactive = (overrides = {}) => mockTask({ isInteractive: true, ...overrides });
    const pool = (reservedCapacity?: number, capacity = 10) =>
      new CostCapacity({ capacity$: of(capacity), reservedCapacity, logger });

    test('has no reserve by default', () => {
      expect(pool().reservedCost).toBe(0);
      expect(pool().availableGeneralCapacity(new Map())).toBe(20);
    });

    test('keeps the reserve out of the general capacity', () => {
      const calculator = pool(3);
      expect(calculator.reservedCost).toBe(6);
      expect(calculator.availableGeneralCapacity(new Map())).toBe(14);
    });

    test('the reserve never leaves less than an ExtraLarge task needs', () => {
      // capacity 5 is 10 cost, exactly an ExtraLarge task
      expect(pool(3, 5).reservedCost).toBe(0);
      // capacity 8 is 16 cost
      expect(pool(10, 8).reservedCost).toBe(6);
    });

    test('tasks other than interactive ones use up the general capacity', () => {
      const calculator = pool(3);
      const tasksInPool = new Map([
        ['1', { ...mockTask() }],
        ['2', { ...mockTask() }],
      ]);
      expect(calculator.availableGeneralCapacity(tasksInPool)).toBe(10);
      expect(calculator.availableCapacity(tasksInPool)).toBe(16);
    });

    test('interactive tasks use the reserve first, leaving the general capacity alone', () => {
      const calculator = pool(3);
      const tasksInPool = new Map([
        ['1', { ...interactive() }],
        ['2', { ...interactive() }],
      ]);
      expect(calculator.availableGeneralCapacity(tasksInPool)).toBe(14);
      expect(calculator.availableCapacity(tasksInPool)).toBe(16);
    });

    test('interactive tasks beyond the reserve take general capacity', () => {
      const calculator = pool(1);
      const tasksInPool = new Map(
        Array.from({ length: 5 }, (_, i) => [`${i}`, { ...interactive() }] as const)
      );
      // 10 used, reserve of 2 not needed for them: general is what is left
      expect(calculator.availableGeneralCapacity(tasksInPool)).toBe(10);
    });

    test('is never negative', () => {
      const calculator = pool(3);
      const tasksInPool = new Map(
        Array.from({ length: 10 }, (_, i) => [`${i}`, { ...mockTask() }] as const)
      );
      expect(calculator.availableGeneralCapacity(tasksInPool)).toBe(0);
    });

    test('the used percentage ignores the idle reserve', () => {
      const calculator = pool(3);
      const tasksInPool = new Map(
        Array.from({ length: 7 }, (_, i) => [`${i}`, { ...mockTask() }] as const)
      );
      // all of the general capacity (14 of 20) is used
      expect(calculator.usedCapacityPercentage(tasksInPool)).toBe(100);
      expect(pool().usedCapacityPercentage(tasksInPool)).toBe(70);
    });

    test('only interactive tasks are placed in the reserve', () => {
      const calculator = pool(3);
      const general = [{ ...mockTask() }, { ...mockTask() }, { ...mockTask() }];
      const urgent = [{ ...interactive() }, { ...interactive() }];
      // 4 cost left in total, none of it general
      const [toRun, leftOver] = calculator.determineTasksToRunBasedOnCapacity(
        [...urgent, ...general],
        4,
        0
      );
      expect(toRun).toEqual(urgent);
      expect(leftOver).toEqual(general);
    });

    test('does not hold tasks back when no general capacity is given', () => {
      const [toRun] = pool(3).determineTasksToRunBasedOnCapacity([{ ...mockTask() }], 4);
      expect(toRun).toHaveLength(1);
    });
  });
});
