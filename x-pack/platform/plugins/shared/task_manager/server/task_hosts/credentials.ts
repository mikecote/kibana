/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { KibanaRequest } from '@kbn/core/server';
import type { WorkerTaskCredentials } from '@kbn/task-manager-worker';

/**
 * What a host needs to open its own Elasticsearch clients for one run.
 *
 * PoC fallback, moved here from the Workflows dispatcher now that Task Manager builds the run
 * request. The internal identity comes from `KBN_RUNNER_ES_NODE` and
 * `KBN_RUNNER_INTERNAL_HEADERS`, and the run user's identity is the fake request's `authorization`
 * header. A real design derives both from Kibana's Elasticsearch config and scopes the user
 * credential to the run.
 */
export const workerTaskCredentials = (
  request: KibanaRequest
): WorkerTaskCredentials | undefined => {
  const node = process.env.KBN_RUNNER_ES_NODE;
  if (!node) return undefined;
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string') {
    throw new Error('A worker task requires a restored run-user authorization header');
  }
  const source = process.env.KBN_RUNNER_INTERNAL_HEADERS;
  if (!source) throw new Error('Worker task internal authorization is not configured');
  let internalHeaders: Record<string, string>;
  try {
    internalHeaders = JSON.parse(source);
    if (
      !internalHeaders ||
      Array.isArray(internalHeaders) ||
      !Object.values(internalHeaders).every((value) => typeof value === 'string') ||
      !internalHeaders.authorization
    ) {
      throw new Error('Invalid headers');
    }
  } catch {
    // Parser errors can include credential text; never propagate them across the host boundary.
    throw new Error('Invalid worker task internal authorization configuration');
  }
  return { node, internalHeaders, userHeaders: { authorization } };
};
