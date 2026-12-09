/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Logger } from '@kbn/core/server';
import { isNullish } from 'utility-types';
import { DEFAULT_CAPACITY } from '../config';
import type { TaskDefinition } from '../task';
import { TaskCost } from '../task';
import type { TaskRunner } from '../task_running';
import type { CapacityOpts, ICapacity } from './types';
import { getCapacityInCost } from './utils';

export class CostCapacity implements ICapacity {
  private maxAllowedCost: number = DEFAULT_CAPACITY;
  private logger: Logger;
  private reservedSlots: number;

  constructor(opts: CapacityOpts) {
    this.logger = opts.logger;
    this.reservedSlots = opts.reservedCapacity ?? 0;
    opts.capacity$.subscribe((capacity) => {
      // Capacity config describes the number of normal-cost tasks that can be
      // run simulatenously. Multiple by the cost of a normal cost to determine
      // the maximum allowed cost
      this.maxAllowedCost = getCapacityInCost(capacity);
      this.logger.debug(
        `Task pool now using ${this.maxAllowedCost} as the max allowed cost which is based on a capacity of ${capacity}`
      );
    });
  }

  public get capacity(): number {
    return this.maxAllowedCost;
  }

  /**
   * Gets how much capacity is currently in use.
   */
  public usedCapacity(tasksInPool: Map<string, TaskRunner>) {
    let result = 0;
    tasksInPool.forEach((task) => {
      result += task.cost;
    });
    return result;
  }

  /**
   * The cost kept free for interactive tasks. It never takes the capacity below what an
   * ExtraLarge task needs, or those could not run at all.
   */
  public get reservedCost(): number {
    return Math.min(
      this.reservedSlots * TaskCost.Normal,
      Math.max(0, this.maxAllowedCost - TaskCost.ExtraLarge)
    );
  }

  /**
   * Gets % of capacity in use. A reserve that is idle doesn't count as capacity, so a node that
   * is busy with everything but interactive tasks reads as fully used.
   */
  public usedCapacityPercentage(tasksInPool: Map<string, TaskRunner>) {
    const generalCapacity = this.capacity - this.reservedCost;
    return generalCapacity > 0
      ? Math.min(100, Math.round((this.usedCapacity(tasksInPool) * 100) / generalCapacity))
      : 100;
  }

  /**
   * Gets the capacity that tasks other than interactive ones may use: all of it, less the
   * reserve and less what those tasks already use.
   */
  public availableGeneralCapacity(tasksInPool: Map<string, TaskRunner>): number {
    let usedByGeneralTasks = 0;
    let used = 0;
    tasksInPool.forEach((task) => {
      used += task.cost;
      if (!task.isInteractive) usedByGeneralTasks += task.cost;
    });
    return Math.max(
      0,
      Math.min(this.capacity - this.reservedCost - usedByGeneralTasks, this.capacity - used)
    );
  }

  /**
   * Gets how much capacity is currently in use by each type.
   */
  public getUsedCapacityByType(tasksInPool: TaskRunner[], type: string) {
    return tasksInPool.reduce(
      (count, runningTask) =>
        runningTask.definition?.type === type ? count + runningTask.cost : count,
      0
    );
  }

  public availableCapacity(
    tasksInPool: Map<string, TaskRunner>,
    taskDefinition?: TaskDefinition | null
  ): number {
    const allAvailableCapacity = this.capacity - this.usedCapacity(tasksInPool);
    if (taskDefinition && !isNullish(taskDefinition.maxConcurrency)) {
      // calculate the max capacity that can be used for this task type based on cost
      const maxCapacityForType = taskDefinition.maxConcurrency * taskDefinition.cost;
      return Math.max(
        Math.min(
          allAvailableCapacity,
          maxCapacityForType -
            this.getUsedCapacityByType([...tasksInPool.values()], taskDefinition.type)
        ),
        0
      );
    }

    return allAvailableCapacity;
  }

  public determineTasksToRunBasedOnCapacity(
    tasks: TaskRunner[],
    availableCapacity: number,
    availableGeneralCapacity: number = availableCapacity
  ): [TaskRunner[], TaskRunner[]] {
    const tasksToRun: TaskRunner[] = [];
    const leftOverTasks: TaskRunner[] = [];

    let capacityAccumulator = 0;
    let generalCapacityAccumulator = 0;
    for (const task of tasks) {
      const taskCost = task.cost;
      const interactive = task.isInteractive === true;
      if (
        capacityAccumulator + taskCost <= availableCapacity &&
        (interactive || generalCapacityAccumulator + taskCost <= availableGeneralCapacity)
      ) {
        tasksToRun.push(task);
        capacityAccumulator += taskCost;
        if (!interactive) generalCapacityAccumulator += taskCost;
      } else {
        leftOverTasks.push(task);
        // Don't claim further tasks even if lower cost tasks are next.
        // It may be an extra large task and we need to make room for it
        // for the next claiming cycle
        capacityAccumulator = availableCapacity;
        generalCapacityAccumulator = availableGeneralCapacity;
      }
    }

    return [tasksToRun, leftOverTasks];
  }
}
