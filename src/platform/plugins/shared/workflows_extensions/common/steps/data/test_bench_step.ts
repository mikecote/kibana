/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { StepCategory } from '@kbn/workflows';
import { z } from '@kbn/zod/v4';
import type { CommonStepDefinition } from '../../step_registry/types';

export const TestBenchStepTypeId = 'test.bench' as const;

/**
 * Test-only step that burns CPU, holds memory or exhausts the heap, so measurements can put a
 * workflow in a known state. It is registered only when `KBN_REMOTE_ENABLE_TEST_STEPS=1`.
 */
export const InputSchema = z.object({
  op: z.enum(['spin', 'alloc', 'oom', 'gc_stall']).optional(),
  durationMs: z.number().optional(),
  sizeMb: z.number().optional(),
  holdMs: z.number().optional(),
  targetMb: z.number().optional(),
  chunkKb: z.number().optional(),
  mode: z.enum(['strings', 'arrays', 'objects']).optional(),
});

export const OutputSchema = z.unknown();

export type TestBenchStepInputSchema = typeof InputSchema;
export type TestBenchStepOutputSchema = typeof OutputSchema;

export const testBenchStepCommonDefinition: CommonStepDefinition<
  TestBenchStepInputSchema,
  TestBenchStepOutputSchema
> = {
  id: TestBenchStepTypeId,
  category: StepCategory.Data,
  label: 'Bench (test only)',
  description:
    'Burns CPU or memory for measurements. Enabled only by KBN_REMOTE_ENABLE_TEST_STEPS.',
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
};
