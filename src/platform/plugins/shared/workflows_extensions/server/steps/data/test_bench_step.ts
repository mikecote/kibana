/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { TestBenchStep } from './test_bench_runtime';
import { testBenchStepCommonDefinition } from '../../../common/steps/data/test_bench_step';
import { createServerStepDefinition } from '../../step_registry/types';

/** The same step the host runs, for a workflow that runs on main. */
export const testBenchStepDefinition = createServerStepDefinition({
  ...testBenchStepCommonDefinition,
  handler: async (context) => {
    const result = (await new TestBenchStep().run('main', context.input, {
      handlerContext: { input: context.input },
    } as never)) as { output?: unknown; error?: Error };
    return result.error ? { error: result.error } : { output: result.output };
  },
});
