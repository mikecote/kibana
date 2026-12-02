/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import type { CoreStart, KibanaRequest } from '@kbn/core/server';
import type { RemoteScopeFacts } from '@kbn/core-remote-server';
import { UIAM_INTERNAL_CALLER_ATTESTATION_HEADER } from '@kbn/core-security-server';
import type { BaseStep, WorkflowYaml } from '@kbn/workflows';
import { WorkflowGraph } from '@kbn/workflows/graph';
import type { WorkflowDispatchFacts, WorkflowRunStart } from './tokens';
import { defaultWorkflowSettings } from '../default_workflow_settings';
import { getInternalUiamCallerAttestationHeaders } from '../lib/get_internal_uiam_caller_attestation_headers';
import type { StepExecutionRepository } from '../repositories/step_execution_repository';
import type { WorkflowExecutionRepository } from '../repositories/workflow_execution_repository';
import { resolveStepOutputLimit } from '../step/resolve_step_output_limit';
import { getOutboundEventChainHeaders } from '../trigger_events/event_context/event_chain_context';
import { buildInputDefaultRenderContext } from '../workflow_context_manager/build_workflow_context';
import type { StepDependencyPlan } from '../workflow_context_manager/step_dependency_plan';

export interface PreparedRemoteRun {
  /** Trusted facts for the run's scope, read from the persisted execution and never from the host. */
  readonly scopeFacts: RemoteScopeFacts;
  /** What the host needs to start the engine loop. */
  readonly start: WorkflowRunStart;
}

/**
 * Reads the persisted execution and works out what the run's scope must hold and what the host
 * needs to start, using the identity approved by the shared guards. Everything here is derived
 * from the execution, so a host cannot supply or change it.
 */
export const prepareRemoteRun = async ({
  coreStart,
  request,
  workflowRunId,
  spaceId,
  facts,
  dependencyPlan,
  repositories,
}: {
  coreStart: CoreStart;
  repositories: {
    workflowExecutionRepository: Pick<WorkflowExecutionRepository, 'getWorkflowExecutionById'>;
    stepExecutionRepository: Pick<StepExecutionRepository, 'getStepExecutionsByWorkflowExecution'>;
  };
  request: KibanaRequest;
  workflowRunId: string;
  spaceId: string;
  facts: WorkflowDispatchFacts;
  dependencyPlan: StepDependencyPlan;
}): Promise<PreparedRemoteRun> => {
  const execution = await repositories.workflowExecutionRepository.getWorkflowExecutionById(
    workflowRunId,
    spaceId
  );
  if (!execution || execution.spaceId !== spaceId) throw new Error('Workflow execution not found');
  const admittedChildren = new Set<string>();
  const steps = await repositories.stepExecutionRepository.getStepExecutionsByWorkflowExecution(
    workflowRunId,
    execution.stepExecutionIds
  );
  for (const step of steps) {
    const childId = step.state?.executionId;
    if (
      step.workflowRunId === workflowRunId &&
      step.spaceId === spaceId &&
      typeof childId === 'string'
    ) {
      const child = await repositories.workflowExecutionRepository.getWorkflowExecutionById(
        childId,
        spaceId
      );
      if (child?.context?.parentWorkflowExecutionId === workflowRunId && child.spaceId === spaceId)
        admittedChildren.add(childId);
    }
  }
  const stepTypes = new Map<string, string>();
  const stepOutputLimits = new Map<string, number>();
  const graph = WorkflowGraph.fromWorkflowDefinition(
    execution.workflowDefinition as WorkflowYaml,
    defaultWorkflowSettings
  );
  for (const node of graph.getAllNodes()) {
    if (
      'configuration' in node &&
      node.configuration &&
      typeof node.configuration === 'object' &&
      'name' in node.configuration &&
      'type' in node.configuration
    ) {
      const configuration = node.configuration as BaseStep;
      stepTypes.set(node.stepId, node.stepType);
      stepOutputLimits.set(
        node.stepId,
        resolveStepOutputLimit(
          () => configuration['max-step-size'],
          () => execution.workflowDefinition.settings?.['max-step-size'],
          () => facts.maxResponseSizeBytes
        )
      );
    }
  }
  const { workflow, metadata, parent } = buildInputDefaultRenderContext(execution, coreStart);
  const inputs = execution.context?.inputs as { source?: unknown } | undefined;
  const attackDiscoveryPersistence = inputs?.source === 'scheduled' ? 'scheduled' : undefined;
  return {
    scopeFacts: {
      runState: {
        workflowRunId,
        spaceId,
        workflowId: execution.workflowId,
        workflowName: execution.workflowDefinition.name,
        admittedChildren,
      },
      stepOutputLimits,
      stepTypes,
      definitionFacts: {
        workflowVersion: workflow.version,
        metadata,
        parent: parent && { workflowId: parent.workflowId, executionId: parent.executionId },
        ...(attackDiscoveryPersistence ? { attackDiscoveryPersistence } : {}),
      },
    },
    start: {
      workflowRunId,
      spaceId,
      kibana: {
        config: coreStart.http.selfClient.getDispatchConfig(),
        authorization: requireRunAuthorization(request),
        uiamAttestation: getInternalUiamCallerAttestationHeaders(coreStart, request)[
          UIAM_INTERNAL_CALLER_ATTESTATION_HEADER
        ],
        eventChainHeaders: getOutboundEventChainHeaders(request, workflowRunId),
      },
      facts,
      dependencyPlan,
    },
  };
};

const requireRunAuthorization = (request: KibanaRequest): string => {
  const { authorization } = request.headers;
  if (typeof authorization !== 'string')
    throw new Error('Worker Kibana HTTP requires run authorization');
  return authorization;
};
