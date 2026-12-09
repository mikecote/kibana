/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

// Basic operation of this task claimer:
// - search for candidate tasks to run, more than we actually can run
// - initial search returns a slimmer task document for I/O efficiency (no params, state or
//   API keys), so candidates are TaskClaimCandidate rather than ConcreteTaskInstance
// - for each task found, do an mget to get the current seq_no and primary_term
// - if the mget result doesn't match the search result, the task is stale
// - from the non-stale search results, return as many as we can run based on available
//   capacity and the cost of each task type to run
// - the tasks we successfully claim are then hydrated into full task documents with a bulkGet

import type { Logger } from 'elastic-apm-node';
import apm from 'elastic-apm-node';
import { withActiveSpan } from '@kbn/tracing-utils';
import type { Subject } from 'rxjs';
import { createWrappedLogger } from '../lib/wrapped_logger';

import { sharedConcurrencyTaskTypes, type TaskTypeDictionary } from '../task_type_dictionary';
import type { TaskClaimerOpts, ClaimOwnershipResult } from '.';
import { getEmptyClaimOwnershipResult, getExcludedTaskTypes } from '.';
import type {
  ConcreteTaskInstance,
  ConcreteTaskInstanceVersion,
  PartialConcreteTaskInstance,
  TaskClaimCandidate,
} from '../task';
import { TaskStatus, TaskCost } from '../task';
import { TASK_MANAGER_TRANSACTION_TYPE } from '../task_running';
import { TASK_MANAGER_MARK_AS_CLAIMED } from '../queries/task_claiming';
import type { TaskClaim } from '../task_events';
import { asTaskClaimEvent, startTaskTimer } from '../task_events';
import { shouldBeOneOf, mustBeAllOf, filterDownBy, matchesClauses } from '../queries/query_clauses';

import {
  interactiveTasks,
  keyedTasksOnlyOnPartitions,
  tasksNotOfGroups,
  tasksOfFullKeyShards,
  tasksOfGroups,
  IdleTaskWithExpiredRunAt,
  InactiveTasks,
  RunningOrClaimingTaskWithExpiredRetryAt,
  getClaimSort,
  EnabledTask,
  OneOfTaskTypes,
  RecognizedTask,
  tasksWithPartitions,
  tasksNotWithIds,
} from '../queries/mark_available_tasks_as_claimed';

import type { TaskStore, SearchOpts, ClaimCandidateSearchResult } from '../task_store';
import { isOk, asOk } from '../lib/result_type';
import { isUnreadableTaskError } from '../lib/errors';
import { selectTasksByCapacity } from './lib/task_selector_by_capacity';
import type { TaskPartitioner } from '../lib/task_partitioner';
import { getRetryAt } from '../lib/get_retry_at';
import { getInteractiveTaskTypes } from '../lib/get_effective_priority';
import { selectClaimCandidates } from './lib/select_claim_candidates';
import type { KeyShardUsage } from './lib/select_claim_candidates';
import type { ClaimLanes, SearchSummary } from './lib/claim_lanes';
import { BATCH_LANE_MAX_DOCS, MAX_GROUP_LANES } from './lib/claim_lanes';

interface OwnershipClaimingOpts {
  claimOwnershipUntil: Date;
  size: number;
  taskTypes: Set<string>;
  getCapacity: (taskType?: string | undefined) => number;
  excludedTaskTypePatterns: string[];
  excludedTaskIds: string[];
  taskStore: TaskStore;
  events$: Subject<TaskClaim>;
  definitions: TaskTypeDictionary;
  taskMaxAttempts: Record<string, number>;
  taskPartitioner: TaskPartitioner;
  logger: Logger;
  interactiveOnly: boolean;
  runningKeyShards: Map<string, KeyShardUsage>;
  lanes?: ClaimLanes;
  fairClaiming: boolean;
}

// Most concurrency key shards to leave out of a search by name. A node can't have more shards
// running than it has capacity, so this is only a safety net.
const MAX_FULL_KEY_SHARDS_IN_QUERY = 50;

const SIZE_MULTIPLIER_FOR_TASK_FETCH = 4;

export async function claimAvailableTasksMget(
  opts: TaskClaimerOpts
): Promise<ClaimOwnershipResult> {
  return withActiveSpan(
    'mark-task-as-claimed',
    {
      attributes: { 'transaction.type': TASK_MANAGER_TRANSACTION_TYPE },
      // Make sure that this is a parent transaction (not a child of any other ongoing transaction)
      root: true,
    },
    async () => {
      const apmTrans = apm.startTransaction(
        TASK_MANAGER_MARK_AS_CLAIMED,
        TASK_MANAGER_TRANSACTION_TYPE
      );

      try {
        const result = await claimAvailableTasks(opts);
        apmTrans.end('success');
        return result;
      } catch (err) {
        apmTrans.end('failure');
        throw err;
      }
    }
  );
}

async function claimAvailableTasks(opts: TaskClaimerOpts): Promise<ClaimOwnershipResult> {
  const { getCapacity, claimOwnershipUntil, batches, events$, taskStore, taskPartitioner } = opts;
  const { definitions, excludedTaskTypes, excludedTaskIds = [], taskMaxAttempts } = opts;
  const logger = createWrappedLogger({ logger: opts.logger, tags: [claimAvailableTasksMget.name] });
  const initialCapacity = getCapacity();
  const generalCapacity = Math.min(opts.generalCapacity ?? initialCapacity, initialCapacity);
  const runningKeyShards = opts.getRunningKeyShards?.() ?? new Map<string, KeyShardUsage>();
  const { lanes, fairClaiming = false } = opts;
  const stopTaskTimer = startTaskTimer();

  // get a list of candidate tasks to claim, with their version info
  const { docs, versionMap, searches, mainSearchIndex, laneSearchGroups, batchSearchIndex } =
    await searchAvailableTasks({
      definitions,
      taskTypes: new Set(definitions.getAllTypes()),
      excludedTaskTypePatterns: excludedTaskTypes,
      excludedTaskIds,
      taskStore,
      events$,
      claimOwnershipUntil,
      getCapacity,
      // set size to accommodate the possibility of retrieving all
      // tasks with the smallest cost, with a size multipler to account
      // for possible conflicts
      size: initialCapacity * TaskCost.Tiny * SIZE_MULTIPLIER_FOR_TASK_FETCH,
      taskMaxAttempts,
      taskPartitioner,
      logger,
      interactiveOnly: opts.interactiveOnly ?? false,
      runningKeyShards,
      lanes,
      fairClaiming,
    });

  // decide what to search on its own next cycle (only the full search says anything about that)
  if (lanes && !opts.interactiveOnly) {
    const groupLaneSummaries = new Map<string, SearchSummary>();
    laneSearchGroups.forEach((group, i) => {
      const search = searches[i];
      if (search) groupLaneSummaries.set(group, search);
    });
    lanes.update({
      main: mainSearchIndex != null ? searches[mainSearchIndex] : undefined,
      groupLanes: groupLaneSummaries,
      batchLane: batchSearchIndex != null ? searches[batchSearchIndex] : undefined,
      isBatchType: (taskType) => definitions.get(taskType)?.batch != null,
      fair: fairClaiming,
    });
  }

  if (docs.length === 0)
    return {
      ...getEmptyClaimOwnershipResult(),
      timing: stopTaskTimer(),
    };

  // use mget to get the latest version of each task
  const docLatestVersions = await taskStore.getDocVersions(docs.map((doc) => `task:${doc.id}`));

  // filter out stale and missing tasks
  const currentTasks: TaskClaimCandidate[] = [];
  const staleTasks: TaskClaimCandidate[] = [];
  const missingTasks: TaskClaimCandidate[] = [];

  for (const searchDoc of docs) {
    const searchVersion = versionMap.get(searchDoc.id);
    const latestVersion = docLatestVersions.get(`task:${searchDoc.id}`);
    if (!searchVersion || !latestVersion) {
      missingTasks.push(searchDoc);
      continue;
    }

    if (
      searchVersion.seqNo === latestVersion.seqNo &&
      searchVersion.primaryTerm === latestVersion.primaryTerm
    ) {
      currentTasks.push(searchDoc);
      continue;
    } else {
      staleTasks.push(searchDoc);
      continue;
    }
  }

  // apply limited concurrency limits (TODO: can currently starve other tasks)
  const candidateTasks = selectTasksByCapacity({ definitions, tasks: currentTasks, batches });

  // apply capacity, interactive reserve, concurrency key limits and fairness to candidate tasks
  const tasksWithMalformedData: TaskClaimCandidate[] = [];
  const { tasksToRun, leftOverTasks, limitedTasks } = selectClaimCandidates({
    tasks: candidateTasks,
    definitions,
    capacity: initialCapacity,
    generalCapacity,
    runningKeyShards,
    fairness: fairClaiming ? lanes : undefined,
  });

  // build the updated task objects we'll claim
  const now = new Date();
  const taskUpdates: PartialConcreteTaskInstance[] = [];
  for (const task of tasksToRun) {
    try {
      taskUpdates.push({
        id: task.id,
        version: task.version,
        scheduledAt:
          task.retryAt != null && new Date(task.retryAt).getTime() < Date.now()
            ? task.retryAt
            : task.runAt,
        status: TaskStatus.Running,
        startedAt: now,
        attempts: task.attempts + 1,
        retryAt: getRetryAt(task, definitions.get(task.taskType)) ?? null,
        ownerId: taskStore.taskManagerId,
      });
    } catch (error) {
      logger.error(
        `Error validating task schema ${task.id}:${task.taskType} during claim: ${JSON.stringify(
          error.message
        )}`
      );
      tasksWithMalformedData.push(task);
    }
  }

  // perform the task object updates, deal with errors
  const updatedTasks: Record<string, PartialConcreteTaskInstance> = {};
  let conflicts = 0;
  // tasks deleted after the version check have nothing left to claim,
  // so they're skipped like missingTasks instead of failing the claim cycle
  let deletedDuringClaim = 0;
  let bulkUpdateErrors = 0;
  let bulkGetErrors = 0;

  const updateResults = await taskStore.bulkPartialUpdate(taskUpdates);
  for (const updateResult of updateResults) {
    if (isOk(updateResult)) {
      updatedTasks[updateResult.value.id] = updateResult.value;
    } else {
      const { id, type, error, status } = updateResult.error;

      // check for 409 conflict errors
      if (status === 409) {
        conflicts++;
      } else if (status === 404 && 'type' in error && error.type === 'document_missing_exception') {
        deletedDuringClaim++;
      } else {
        logger.error(`Error updating task ${id}:${type} during claim: ${JSON.stringify(error)}`);
        bulkUpdateErrors++;
      }
    }
  }

  // perform an mget to get the full task instance for claiming
  const unreadableTasks: PartialConcreteTaskInstance[] = [];
  const fullTasksToRun = (await taskStore.bulkGet(Object.keys(updatedTasks))).reduce<
    ConcreteTaskInstance[]
  >((acc, task) => {
    if (isOk(task) && task.value.version !== updatedTasks[task.value.id].version) {
      logger.warn(
        `Task ${task.value.id} was modified during the claiming phase, skipping until the next claiming cycle.`
      );
      conflicts++;
    } else if (isOk(task)) {
      acc.push(task.value);
    } else if (task.error.error.statusCode === 404) {
      deletedDuringClaim++;
    } else {
      const { id, type, error } = task.error;
      logger.error(`Error getting full task ${id}:${type} during claim: ${error.message}`);
      bulkGetErrors++;
      if (isUnreadableTaskError(error) && updatedTasks[id]) {
        unreadableTasks.push(updatedTasks[id]);
      }
    }
    return acc;
  }, []);

  await markUnreadableTasksAsFailed({ taskStore, tasks: unreadableTasks, logger });

  // TODO: need a better way to generate stats
  const missing = missingTasks.length + deletedDuringClaim;
  const message = `task claimer claimed: ${fullTasksToRun.length}; stale: ${staleTasks.length}; conflicts: ${conflicts}; missing: ${missing}; capacity reached: ${leftOverTasks.length}; updateErrors: ${bulkUpdateErrors}; getErrors: ${bulkGetErrors}; malformed data errors: ${tasksWithMalformedData.length}`;
  logger.debug(message);

  // build results
  const finalResult = {
    stats: {
      tasksUpdated: fullTasksToRun.length,
      tasksConflicted: conflicts,
      tasksClaimed: fullTasksToRun.length,
      tasksLeftUnclaimed: leftOverTasks.length,
      tasksErrors: bulkUpdateErrors + bulkGetErrors + tasksWithMalformedData.length,
      staleTasks: staleTasks.length,
      ...(limitedTasks.length > 0 ? { tasksLimited: limitedTasks.length } : {}),
    },
    docs: fullTasksToRun,
    timing: stopTaskTimer(),
  };

  for (const doc of fullTasksToRun) {
    events$.next(asTaskClaimEvent(doc.id, asOk(doc), finalResult.timing));
  }

  return finalResult;
}

interface MarkUnreadableTasksAsFailedOpts {
  taskStore: TaskStore;
  tasks: PartialConcreteTaskInstance[];
  logger: Logger;
}

// An unreadable task fails the same way on every claim, so it's taken out of the claim cycle
// instead of being left running until its retryAt.
async function markUnreadableTasksAsFailed({
  taskStore,
  tasks,
  logger,
}: MarkUnreadableTasksAsFailedOpts): Promise<void> {
  if (tasks.length === 0) return;

  try {
    const results = await taskStore.bulkPartialUpdate(
      tasks.map(({ id, version, attempts = 0 }) => ({
        id,
        version,
        status: TaskStatus.Failed,
        attempts: Math.max(attempts - 1, 0),
        startedAt: null,
        retryAt: null,
        ownerId: null,
      }))
    );
    for (const result of results) {
      if (!isOk(result)) {
        const { id, type, error } = result.error;
        logger.warn(
          `Error marking unreadable task ${id}:${type} as failed during claim: ${JSON.stringify(
            error
          )}`
        );
      }
    }
  } catch (e) {
    logger.warn(`Error marking unreadable tasks as failed during claim: ${e.message}`);
  }
}

interface SearchAvailableTasksResponse {
  docs: TaskClaimCandidate[];
  versionMap: Map<string, ConcreteTaskInstanceVersion>;
  /** What each search returned, in the order the searches were sent */
  searches: ClaimCandidateSearchResult[];
  /** Index of the search for all tasks that aren't in a lane, if there was one */
  mainSearchIndex?: number;
  /** Index of the search for the task types that allow batches and have a lot of tasks waiting */
  batchSearchIndex?: number;
  /** The groups the first searches are for, one lane each */
  laneSearchGroups: string[];
}

let lastPartitionWarningLog: number | undefined;
export const NO_ASSIGNED_PARTITIONS_WARNING_INTERVAL = 60000;

async function searchAvailableTasks({
  definitions,
  taskTypes,
  excludedTaskTypePatterns,
  excludedTaskIds,
  taskStore,
  getCapacity,
  size,
  taskPartitioner,
  logger,
  interactiveOnly,
  runningKeyShards,
  lanes,
  fairClaiming,
}: OwnershipClaimingOpts): Promise<SearchAvailableTasksResponse> {
  const excludedTaskTypes = new Set(getExcludedTaskTypes(definitions, excludedTaskTypePatterns));
  const claimPartitions = buildClaimPartitions({
    types: taskTypes,
    excludedTaskTypes,
    getCapacity,
    definitions,
  });
  const partitions = await taskPartitioner.getPartitions();
  if (
    partitions.length === 0 &&
    (lastPartitionWarningLog == null ||
      lastPartitionWarningLog <= Date.now() - NO_ASSIGNED_PARTITIONS_WARNING_INTERVAL)
  ) {
    logger.warn(
      `Background task node "${taskPartitioner.getPodName()}" has no assigned partitions, claiming against all partitions`
    );
    lastPartitionWarningLog = Date.now();
  }

  if (partitions.length !== 0 && lastPartitionWarningLog) {
    lastPartitionWarningLog = undefined;
    logger.info(
      `Background task node "${taskPartitioner.getPodName()}" now claiming with assigned partitions`
    );
  }

  const sort: NonNullable<SearchOpts['sort']> = getClaimSort(definitions);
  const notExcludedById = excludedTaskIds.length ? tasksNotWithIds(excludedTaskIds) : undefined;

  // Tasks with a concurrency key are claimed only where this node is their partition's designated
  // owner, and only while their shard on this node has room left.
  const fullKeyShards = [...runningKeyShards.values()]
    .filter(({ count, shardLimit }) => count >= shardLimit)
    .slice(0, MAX_FULL_KEY_SHARDS_IN_QUERY);
  const keyedTaskClauses = [
    keyedTasksOnlyOnPartitions(partitions.length ? taskPartitioner.getDesignatedPartitions() : []),
    fullKeyShards.length ? tasksOfFullKeyShards(fullKeyShards) : undefined,
  ];

  const baseQuery = (types: string[]) =>
    mustBeAllOf(
      // Task must be enabled
      EnabledTask,
      // a task type that's not excluded (may be removed or not)
      OneOfTaskTypes('task.taskType', types),
      // Either a task with idle status and runAt <= now or
      // status running or claiming with a retryAt <= now.
      shouldBeOneOf(IdleTaskWithExpiredRunAt, RunningOrClaimingTaskWithExpiredRetryAt),
      // must have a status that isn't 'unrecognized'
      RecognizedTask
    );

  const searches: SearchOpts[] = [];

  // not handling removed types yet

  if (interactiveOnly) {
    // The general capacity is used up, so look only for the tasks that may use the reserve
    const types = [
      ...claimPartitions.unlimitedTypes,
      ...[...claimPartitions.limitedTypes.keys()].flatMap((key) => key.split(',')),
    ];
    if (types.length > 0) {
      searches.push({
        query: matchesClauses(
          baseQuery(types),
          filterDownBy(InactiveTasks),
          partitions.length ? tasksWithPartitions(partitions) : undefined,
          interactiveTasks(getInteractiveTaskTypes(definitions)),
          ...keyedTaskClauses,
          notExcludedById
        ),
        sort,
        size,
        seq_no_primary_term: true,
      });
    }
    return await runSearches(taskStore, searches, { laneSearchGroups: [] });
  }

  // Task types that allow batches and have more tasks waiting than the main search shows are
  // searched on their own, with room for the tasks of all the batches this node can run
  const batchTypes = lanes
    ? lanes
        .getBatchLaneTypes()
        .filter((type) => claimPartitions.unlimitedTypes.includes(type) && definitions.get(type))
    : [];
  const otherTypes = claimPartitions.unlimitedTypes.filter((type) => !batchTypes.includes(type));

  // Groups with a big backlog get a search of their own, so they can't hide the other groups
  const laneGroups = lanes ? lanes.getGroupLanes().slice(0, MAX_GROUP_LANES) : [];
  const laneSearchGroups: string[] = [];
  if (otherTypes.length > 0) {
    for (const group of laneGroups) {
      laneSearchGroups.push(group);
      searches.push({
        query: matchesClauses(
          baseQuery(otherTypes),
          filterDownBy(InactiveTasks),
          partitions.length ? tasksWithPartitions(partitions) : undefined,
          tasksOfGroups([group]),
          ...keyedTaskClauses,
          notExcludedById
        ),
        sort,
        size,
        seq_no_primary_term: true,
      });
    }
  }

  let batchSearchIndex: number | undefined;
  if (batchTypes.length > 0) {
    batchSearchIndex = searches.length;
    const slots = batchTypes.map((type) => {
      const batch = definitions.get(type)!.batch!;
      return {
        maxSize: batch.maxSize,
        cost: batch.cost ?? definitions.get(type)!.cost,
      };
    });
    const batchSlotsAvailable = Math.floor(
      getCapacity() / Math.min(...slots.map((slot) => slot.cost))
    );
    searches.push({
      query: matchesClauses(
        baseQuery(batchTypes),
        filterDownBy(InactiveTasks),
        partitions.length ? tasksWithPartitions(partitions) : undefined,
        ...keyedTaskClauses,
        notExcludedById
      ),
      sort,
      size: Math.min(
        BATCH_LANE_MAX_DOCS,
        Math.max(size, batchSlotsAvailable * Math.max(...slots.map((slot) => slot.maxSize)))
      ),
      seq_no_primary_term: true,
    });
  }

  // add search for unlimited types
  let mainSearchIndex: number | undefined;
  if (otherTypes.length > 0) {
    mainSearchIndex = searches.length;
    searches.push({
      query: matchesClauses(
        baseQuery(otherTypes),
        filterDownBy(InactiveTasks),
        partitions.length ? tasksWithPartitions(partitions) : undefined,
        laneSearchGroups.length ? tasksNotOfGroups(laneSearchGroups) : undefined,
        ...keyedTaskClauses,
        notExcludedById
      ),
      sort, // note: we could optimize this to not sort on priority, for this case
      size,
      seq_no_primary_term: true,
    });
  }

  // add searches for limited types
  for (const [types, capacity] of claimPartitions.limitedTypes) {
    searches.push({
      query: matchesClauses(
        baseQuery(types.split(',')),
        filterDownBy(InactiveTasks),
        partitions.length ? tasksWithPartitions(partitions) : undefined,
        ...keyedTaskClauses,
        notExcludedById
      ),
      sort,
      size: capacity * SIZE_MULTIPLIER_FOR_TASK_FETCH,
      seq_no_primary_term: true,
    });
  }

  return await runSearches(taskStore, searches, {
    mainSearchIndex,
    batchSearchIndex,
    laneSearchGroups,
  });
}

async function runSearches(
  taskStore: TaskStore,
  searches: SearchOpts[],
  indices: {
    mainSearchIndex?: number;
    batchSearchIndex?: number;
    laneSearchGroups: string[];
  }
): Promise<SearchAvailableTasksResponse> {
  if (searches.length === 0) {
    return { docs: [], versionMap: new Map(), searches: [], laneSearchGroups: [] };
  }
  const result = await taskStore.msearch(searches);
  return {
    ...result,
    searches: result.searches ?? [{ docs: result.docs, total: result.docs.length, took: 0 }],
    ...indices,
  };
}

interface ClaimPartitions {
  unlimitedTypes: string[];
  // Map where key is a limited concurrency task type and value is the current capacity
  // Key can also be a comma-delimited list of limited concurrency task types that share the same concurrency.
  //   In this case, the value is the minimum available capacity across all shared concurrency task types.
  //   For example, if taskTypeA and taskTypeB share concurrency and taskTypeA has a capacity of 2 while taskTypeB
  //     has a capacity of 4, the Map value will be
  //     Map {
  //       'taskTypeA,taskTypeB' => 2
  //     }
  limitedTypes: Map<string, number>;
}

interface BuildClaimPartitionsOpts {
  types: Set<string>;
  excludedTaskTypes: Set<string>;
  getCapacity: (taskType?: string) => number;
  definitions: TaskTypeDictionary;
}

function buildClaimPartitions(opts: BuildClaimPartitionsOpts): ClaimPartitions {
  const result: ClaimPartitions = {
    unlimitedTypes: [],
    limitedTypes: new Map(),
  };

  const { types, excludedTaskTypes, getCapacity, definitions } = opts;
  for (const type of types) {
    const definition = definitions.get(type);
    if (definition == null) continue;

    if (excludedTaskTypes.has(type)) continue;

    if (definition.maxConcurrency == null) {
      result.unlimitedTypes.push(definition.type);
      continue;
    }

    // task type has maxConcurrency defined

    const isSharingConcurrency = sharedConcurrencyTaskTypes(type);
    if (isSharingConcurrency) {
      let minCapacity = null;
      for (const sharedType of isSharingConcurrency) {
        const def = definitions.get(sharedType);
        if (def) {
          const capacity = getCapacity(def.type) / def.cost;
          if (minCapacity == null) {
            minCapacity = capacity;
          } else if (capacity < minCapacity) {
            minCapacity = capacity;
          }
        }
      }
      if (minCapacity) {
        result.limitedTypes.set(isSharingConcurrency.join(','), minCapacity);
      }
    } else {
      const capacity = getCapacity(definition.type) / definition.cost;
      if (capacity !== 0) {
        result.limitedTypes.set(definition.type, capacity);
      }
    }
  }

  return result;
}
