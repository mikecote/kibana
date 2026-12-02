/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import { hostOptions } from './task_hosts';

describe('hostOptions', () => {
  it('applies the measured memory profile', () => {
    expect(hostOptions({ max_heap_mb: 512 }, {})).toEqual({
      maxOldGenerationMb: 512,
      maxYoungGenerationMb: 4,
      execArgv: ['--optimize-for-size'],
      env: {},
    });
  });

  it('passes jemalloc to a child process when Kibana has it, with the measured tuning', () => {
    expect(
      hostOptions({ max_heap_mb: 1024 }, { LD_PRELOAD: '/usr/lib/libjemalloc.so.2' }).env
    ).toEqual({
      LD_PRELOAD: '/usr/lib/libjemalloc.so.2',
      MALLOC_CONF: 'narenas:2,dirty_decay_ms:0,muzzy_decay_ms:0',
    });
  });

  it('keeps an allocator tuning Kibana was started with', () => {
    expect(
      hostOptions(
        { max_heap_mb: 1024 },
        { LD_PRELOAD: '/lib/jemalloc.so', MALLOC_CONF: 'narenas:1' }
      ).env
    ).toEqual({ LD_PRELOAD: '/lib/jemalloc.so', MALLOC_CONF: 'narenas:1' });
  });
});
