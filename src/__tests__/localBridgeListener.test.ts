import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerLocalBridgeListener, type LocalBridgeListenerHandlers } from '../bridge/localBridgeListener';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const request = { requestId: 'run-1', mode: 'free', prompt: '只回复OK', providers: ['claude'], newSession: false };

function emit(event: string, payload: unknown) {
  const [, listener] = vi.mocked(listen).mock.calls.find(([name]) => name === event)!;
  return listener({ event, id: 1, payload });
}

describe('Local Bridge listener', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
    vi.mocked(listen).mockReset().mockResolvedValue(vi.fn());
  });

  const newSession = vi.fn<LocalBridgeListenerHandlers['newSession']>();

  it.each(['sync', 'async'])('sends a correlated error for a %s handler failure', async (kind) => {
    const run = vi.fn<LocalBridgeListenerHandlers['run']>();
    if (kind === 'sync') run.mockImplementation(() => { throw new Error('dispatch failed'); });
    else run.mockRejectedValue(new Error('dispatch failed'));
    const cleanup = await registerLocalBridgeListener({ run, newSession });

    await emit('bridge:run', request);

    expect(invoke).toHaveBeenCalledExactlyOnceWith('bridge_complete', {
      requestId: 'run-1', result: { providersOk: [], error: 'dispatch failed' },
    });
    cleanup();
  });

  it('returns an error for an invalid run with a valid request ID', async () => {
    const run = vi.fn<LocalBridgeListenerHandlers['run']>();
    const cleanup = await registerLocalBridgeListener({ run, newSession });

    await emit('bridge:run', { ...request, mode: 'invalid' });

    expect(run).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('bridge_complete', {
      requestId: 'run-1', result: { providersOk: [], error: 'invalid bridge:run payload' },
    });
    cleanup();
  });

  it('falls back to a small error completion if invoking with the result fails', async () => {
    const reply = { mode: 'free' as const, providersOk: ['claude' as const], transcript: 'OK' };
    const run = vi.fn<LocalBridgeListenerHandlers['run']>().mockResolvedValue(reply);
    vi.mocked(invoke).mockRejectedValueOnce('IPC payload rejected');
    const cleanup = await registerLocalBridgeListener({ run, newSession });

    await emit('bridge:run', request);

    expect(invoke).toHaveBeenNthCalledWith(1, 'bridge_complete', { requestId: 'run-1', result: reply });
    expect(invoke).toHaveBeenNthCalledWith(2, 'bridge_complete', {
      requestId: 'run-1', result: { providersOk: [], error: 'IPC payload rejected' },
    });
    cleanup();
  });

  it('uses the same completion command for a standalone new session', async () => {
    const result = { providersOk: ['claude' as const] };
    const reset = vi.fn<LocalBridgeListenerHandlers['newSession']>().mockResolvedValue(result);
    const cleanup = await registerLocalBridgeListener({ run: vi.fn(), newSession: reset });

    await emit('bridge:new-session', { requestId: 'reset-1', providers: ['claude'] });

    expect(reset).toHaveBeenCalledExactlyOnceWith(['claude']);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('bridge_complete', { requestId: 'reset-1', result });
    cleanup();
  });

  it('unregisters the run listener on partial registration failure', async () => {
    const cleanup = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(cleanup).mockRejectedValueOnce(new Error('listen failed'));

    await expect(registerLocalBridgeListener({ run: vi.fn(), newSession })).rejects.toThrow('listen failed');

    expect(cleanup).toHaveBeenCalledOnce();
  });
});
