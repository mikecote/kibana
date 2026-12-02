/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the "Elastic License
 * 2.0", the "GNU Affero General Public License v3.0 only", and the "Server Side
 * Public License v 1"; you may not use this file except in compliance with, at
 * your election, the "Elastic License 2.0", the "GNU Affero General Public
 * License v3.0 only", or the "Server Side Public License, v 1".
 */

import { Client } from '@elastic/elasticsearch';
import { ExecutorDataPlane } from './executor_data_plane';

const mockClose = jest.fn().mockResolvedValue(undefined);

jest.mock('@elastic/elasticsearch', () => ({
  Client: jest.fn().mockImplementation(() => ({ close: mockClose })),
}));

const credentials = {
  node: 'http://localhost:9200',
  internalHeaders: { authorization: 'Basic internal' },
  userHeaders: { authorization: 'ApiKey scoped' },
};

beforeEach(() => jest.clearAllMocks());

it('binds distinct dispatch identities and releases client references', async () => {
  const data = new ExecutorDataPlane();
  await data.open('run', credentials);
  expect(data.internal('run')).not.toBe(data.user('run'));
  expect(jest.mocked(Client).mock.calls.map(([options]) => options?.headers)).toEqual([
    { authorization: 'Basic internal', 'x-elastic-product-origin': 'kibana' },
    { authorization: 'ApiKey scoped', 'x-elastic-product-origin': 'kibana' },
  ]);
  await data.close('run');
  expect(mockClose).toHaveBeenCalledTimes(2);
  expect(() => data.user('run')).toThrow('scope is closed');
  expect(() => data.internal()).toThrow('No active workflow run');
  await data.open('next', credentials);
  await data.close('next');
  expect(Client).toHaveBeenCalledTimes(4);
  expect(mockClose).toHaveBeenCalledTimes(4);
});

it('keeps the clients of runs that share a host apart, and releases each on its own', async () => {
  const data = new ExecutorDataPlane();
  await Promise.all([data.open('first', credentials), data.open('second', credentials)]);
  expect(data.user('first')).not.toBe(data.user('second'));
  expect(data.internal('first')).not.toBe(data.internal('second'));
  await data.close('first');
  expect(() => data.user('first')).toThrow('scope is closed');
  expect(data.user('second')).toBeDefined();
  // Without a scope, another run's internal client serves.
  expect(data.internal()).toBe(data.internal('second'));
  await data.close('second');
  expect(mockClose).toHaveBeenCalledTimes(4);
});

it('refuses to open the same scope twice', async () => {
  const data = new ExecutorDataPlane();
  await data.open('run', credentials);
  await expect(data.open('run', credentials)).rejects.toThrow('already has open clients');
  await data.close('run');
});

it('refuses missing credentials before loading or constructing clients', async () => {
  const data = new ExecutorDataPlane();
  await expect(data.open('run')).rejects.toThrow('separate internal and run-user');
  expect(Client).not.toHaveBeenCalled();
});
