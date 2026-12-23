/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { Observable } from 'rxjs';
import type { Logger } from '@kbn/core/server';
import type { TaskRunner } from '../task_running';
import type { TaskDefinition } from '../task';

export interface ICapacity {
  get capacity(): number;
  availableCapacity(
    tasksInPool: Map<string, TaskRunner>,
    taskDefinition?: TaskDefinition | null
  ): number;
  usedCapacity(tasksInPool: Map<string, TaskRunner>): number;
  /** The part of the available capacity that tasks other than interactive ones may use */
  availableGeneralCapacity(tasksInPool: Map<string, TaskRunner>): number;
  usedCapacityPercentage(tasksInPool: Map<string, TaskRunner>): number;
  getUsedCapacityByType(tasksInPool: TaskRunner[], type: string): number;
  determineTasksToRunBasedOnCapacity(
    tasks: TaskRunner[],
    availableCapacity: number,
    availableGeneralCapacity?: number
  ): [TaskRunner[], TaskRunner[]];
}

export interface CapacityOpts {
  capacity$: Observable<number>;
  /** Normal-cost task slots to keep free for interactive tasks, 0 (the default) for none */
  reservedCapacity?: number;
  logger: Logger;
}
