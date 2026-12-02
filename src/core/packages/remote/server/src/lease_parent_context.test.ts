/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License, v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { randomUUID } from 'node:crypto';
import {
  associateRemoteLeaseChild,
  bindRemoteLeaseChild,
  captureRemoteLeaseParent,
  getRemoteLeaseParent,
  registerRemoteLeaseParents,
  reserveRemoteLeaseChild,
  runWithCapturedLeaseParent,
  withRemoteLeaseParent,
  type RemoteLeaseParent,
} from './lease_parent_context';
import type { ScopeLookup } from './contracts';

/**
 * A minimal stand-in for Task Manager's `RemoteLeasePool`: one host per instance, and a nested
 * instance per nested lease. It exists only to exercise the lease-parent-context protocol
 * (ancestry, scheduled-child reservation) against something host-shaped.
 */
class TestLeasePool<T> {
  private host?: { value: T; release: () => Promise<void> };
  private readonly activeLeases = new Map<object, { runId: string }>();
  private readonly scheduledParents = new Map<string, RemoteLeaseParent>();
  private readonly nested = new Set<TestLeasePool<T>>();

  constructor(private readonly create: () => Promise<T>) {}

  async acquire(
    settingsKey: string,
    signal?: AbortSignal,
    identity?: { runId: string; parent?: RemoteLeaseParent }
  ): Promise<{ value: T; parentToken: object; release: (discard?: boolean) => Promise<void> }> {
    const reservation = identity ? this.scheduledParents.get(identity.runId) : undefined;
    if (
      reservation &&
      identity &&
      this.activeLeases.has(reservation.token) &&
      !reservation.signal.aborted
    ) {
      return this.acquireNested(identity.runId, reservation);
    }
    const parent = identity?.parent;
    const held = parent?.isActive() ? this.activeLeases.get(parent.token) : undefined;
    if (held && parent && identity) return this.acquireNested(identity.runId, parent);
    if (!this.host) this.host = { value: await this.create(), release: async () => {} };
    const parentToken = {};
    this.activeLeases.set(parentToken, { runId: identity?.runId ?? 'unknown' });
    let released = false;
    return {
      value: this.host.value,
      parentToken,
      release: async () => {
        if (released) return;
        released = true;
        this.activeLeases.delete(parentToken);
      },
    };
  }

  associateScheduledChild(childExecutionId: string, parent: RemoteLeaseParent): void {
    if (!this.activeLeases.has(parent.token)) return;
    this.scheduledParents.set(childExecutionId, parent);
  }

  reserveScheduledChild(parent: RemoteLeaseParent): string {
    if (!this.activeLeases.has(parent.token)) return '';
    const slot = `\0${randomUUID()}`;
    this.scheduledParents.set(slot, parent);
    return slot;
  }

  bindScheduledChild(slot: string, childExecutionId: string): void {
    const reservation = this.scheduledParents.get(slot);
    if (!reservation) return;
    this.scheduledParents.delete(slot);
    this.scheduledParents.set(childExecutionId, reservation);
  }

  releaseScheduledReservation(slot: string): void {
    this.scheduledParents.delete(slot);
  }

  private async acquireNested(runId: string, parent: RemoteLeaseParent) {
    if (this.scheduledParents.has(runId)) this.scheduledParents.delete(runId);
    const pool = new TestLeasePool(this.create);
    this.nested.add(pool);
    const acquired = await pool.acquire(runId);
    const parentToken = {};
    this.activeLeases.set(parentToken, { runId });
    let released = false;
    return {
      value: acquired.value,
      parentToken,
      release: async () => {
        if (released) return;
        released = true;
        this.activeLeases.delete(parentToken);
        await acquired.release();
        this.nested.delete(pool);
      },
    };
  }

  async stop(): Promise<void> {
    await Promise.all([...this.nested].map((pool) => pool.stop()));
    await this.host?.release();
    this.host = undefined;
  }
}

it('invalidates capacity ancestry for background work that outlives its coordinator invocation', async () => {
  let hosts = 0;
  const pool = new TestLeasePool(async () => ++hosts);
  const lease = await pool.acquire('', undefined, { runId: 'parent' });
  const controller = new AbortController();
  const scopes: ScopeLookup = {
    get: jest.fn(),
    getRunDefinitionFacts: jest.fn(),
    getRunState: jest.fn().mockReturnValue({ workflowRunId: 'parent' }),
    getAbortSignal: () => controller.signal,
    resolveStepType: jest.fn(),
    resolveStepOutputLimit: jest.fn(),
    admitChild: jest.fn(),
  };
  registerRemoteLeaseParents(scopes, () => ({
    token: lease.parentToken,
    signal: controller.signal,
  }));
  const proceed = Promise.withResolvers<void>();
  let background: Promise<{ value: number; release: () => Promise<void> }> | undefined;
  try {
    await withRemoteLeaseParent(scopes, 'scope', async () => {
      const active = getRemoteLeaseParent();
      expect(active?.runId).toBe('parent');
      const nested = await pool.acquire('', undefined, { runId: 'nested', parent: active });
      expect(nested.value).not.toBe(lease.value);
      await nested.release();
      background = proceed.promise.then(() => {
        expect(getRemoteLeaseParent()).toBeUndefined();
        return pool.acquire('', undefined, { runId: 'late', parent: getRemoteLeaseParent() });
      });
    });
    expect(getRemoteLeaseParent()).toBeUndefined();
    proceed.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(hosts).toBe(2);
    await lease.release();
    const late = await background;
    expect(late?.value).toBe(lease.value);
    await late?.release();
  } finally {
    await lease.release();
    await pool.stop();
  }
});

it('grants a scheduled child a distinct host after the scheduling callback returns while the parent lease is held', async () => {
  let hosts = 0;
  const pool = new TestLeasePool(async () => ++hosts);
  const lease = await pool.acquire('', undefined, { runId: 'parent' });
  const controller = new AbortController();
  const scopes: ScopeLookup = {
    get: jest.fn(),
    getRunDefinitionFacts: jest.fn(),
    getRunState: jest.fn().mockReturnValue({ workflowRunId: 'parent' }),
    getAbortSignal: () => controller.signal,
    resolveStepType: jest.fn(),
    resolveStepOutputLimit: jest.fn(),
    admitChild: jest.fn(),
  };
  registerRemoteLeaseParents(scopes, () => ({
    token: lease.parentToken,
    signal: controller.signal,
    associateChild: (childExecutionId, parent) =>
      pool.associateScheduledChild(childExecutionId, parent),
    reserveChild: (parent) => pool.reserveScheduledChild(parent),
    bindChild: (slot, childExecutionId) => pool.bindScheduledChild(slot, childExecutionId),
    releaseChild: (slot) => pool.releaseScheduledReservation(slot),
  }));
  try {
    await withRemoteLeaseParent(scopes, 'scope', async () => {
      associateRemoteLeaseChild('child');
    });
    expect(getRemoteLeaseParent()).toBeUndefined();
    const blocked = new AbortController();
    const timer = setTimeout(() => blocked.abort(new Error('blocked behind parent')), 1000);
    const child = await pool.acquire('', blocked.signal, { runId: 'child' });
    clearTimeout(timer);
    expect(child.value).not.toBe(lease.value);
    expect(Reflect.get(pool, 'scheduledParents').size).toBe(0);
    await child.release();
  } finally {
    await lease.release();
    await pool.stop();
  }
});

it('reserves a child scheduled after async launch using the captured parent binding', async () => {
  let hosts = 0;
  const pool = new TestLeasePool(async () => ++hosts);
  const lease = await pool.acquire('', undefined, { runId: 'parent' });
  const controller = new AbortController();
  const scopes: ScopeLookup = {
    get: jest.fn(),
    getRunDefinitionFacts: jest.fn(),
    getRunState: jest.fn().mockReturnValue({ workflowRunId: 'parent' }),
    getAbortSignal: () => controller.signal,
    resolveStepType: jest.fn(),
    resolveStepOutputLimit: jest.fn(),
    admitChild: jest.fn(),
  };
  registerRemoteLeaseParents(scopes, () => ({
    token: lease.parentToken,
    signal: controller.signal,
    reserveChild: (parent) => pool.reserveScheduledChild(parent),
    bindChild: (slot, childExecutionId) => pool.bindScheduledChild(slot, childExecutionId),
    releaseChild: (slot) => pool.releaseScheduledReservation(slot),
  }));
  const binding = captureRemoteLeaseParent(scopes, 'scope');
  if (!binding) throw new Error('Expected a captured parent binding');
  try {
    await withRemoteLeaseParent(scopes, 'scope', async () => undefined);
    expect(getRemoteLeaseParent()).toBeUndefined();
    await runWithCapturedLeaseParent(binding, async () => {
      await new Promise((resolve) => setImmediate(resolve));
      expect(getRemoteLeaseParent()).toBeUndefined();
      const slot = reserveRemoteLeaseChild();
      if (!slot) throw new Error('Expected a reserved nesting slot');
      bindRemoteLeaseChild(slot, 'child');
    });
    const child = await pool.acquire('', undefined, { runId: 'child' });
    expect(child.value).not.toBe(lease.value);
    await child.release();
  } finally {
    await lease.release();
    await pool.stop();
  }
});
