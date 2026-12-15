import { expect, test } from 'bun:test';
import { MACHINE_PORTS_MESSAGE_BYTES } from '@ruimte/desktop-bridge';
import { parseMachinePortsRequest, parseToShell } from './messages';

test('reads the machine of an open and nothing beside it', () => {
    expect(parseMachinePortsRequest({ endpointId: 'machine-a', extra: 'dropped' })).toEqual({ endpointId: 'machine-a' });
    expect(parseMachinePortsRequest({ endpointId: '' })).toBeNull();
    expect(parseMachinePortsRequest({ endpointId: 'x'.repeat(1025) })).toBeNull();
    expect(parseMachinePortsRequest('machine-a')).toBeNull();
});

test('keeps the four messages of the page and drops anything else', () => {
    expect(parseToShell({ kind: 'opened', id: 'a', stream: 1, error: null })).toEqual({ kind: 'opened', id: 'a', stream: 1, error: null });
    expect(parseToShell({ kind: 'end', id: 'a', stream: 1, reason: 'x'.repeat(400) })).toMatchObject({ reason: 'x'.repeat(300) });
    expect(parseToShell({ kind: 'flushed', id: 'a', stream: 1, bytes: -1 })).toBeNull();
    expect(parseToShell({ kind: 'data', id: 'a', stream: 1, data: new Uint8Array(MACHINE_PORTS_MESSAGE_BYTES + 1) })).toBeNull();
    expect(parseToShell({ kind: 'data', id: 'a', stream: 1, data: 'text' })).toBeNull();
    expect(parseToShell({ kind: 'open', id: 'a', stream: 1, port: 80, host: '127.0.0.1' })).toBeNull();
    expect(parseToShell({ kind: 'opened', id: 'a', stream: 0, error: null })).toBeNull();
});
