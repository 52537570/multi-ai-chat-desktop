/* eslint-disable no-restricted-imports -- Local Bridge is the single Tauri event boundary. */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AIProvider, ChatMode } from '../../shared/types';
import { ALL_AI_PROVIDERS } from '../../shared/constants';

const PROVIDERS = new Set<AIProvider>(ALL_AI_PROVIDERS);
const MODES = new Set<ChatMode>(['free', 'debate', 'consult', 'coding', 'roundtable']);

interface BridgeRunEvent {
  requestId: string;
  mode: ChatMode;
  prompt: string;
  providers?: string[];
  newSession?: boolean;
}

interface BridgeNewSessionEvent {
  requestId: string;
  providers?: string[];
}

export interface BridgeWorkflowResult {
  mode?: ChatMode;
  transcript?: string;
  summary?: string;
  providersOk: AIProvider[];
  error?: string;
}

export interface LocalBridgeListenerHandlers {
  run: (request: { mode: ChatMode; prompt: string; providers: AIProvider[]; newSession: boolean }) => Promise<BridgeWorkflowResult>;
  newSession: (providers?: AIProvider[]) => Promise<BridgeWorkflowResult>;
}

function providersOf(value: unknown): AIProvider[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((provider): provider is AIProvider => typeof provider === 'string' && PROVIDERS.has(provider as AIProvider)))];
}

function validMode(value: unknown): value is ChatMode {
  return typeof value === 'string' && MODES.has(value as ChatMode);
}

function failure(message: string): BridgeWorkflowResult {
  return { providersOk: [], error: message };
}

async function complete(requestId: string, result: BridgeWorkflowResult): Promise<void> {
  await invoke('bridge_complete', { requestId, result });
}

async function handleRequest(
  requestId: string | undefined,
  run: () => Promise<BridgeWorkflowResult>,
): Promise<void> {
  try {
    if (typeof requestId !== 'string' || !requestId) throw new Error('missing bridge request ID');
    await complete(requestId, await run());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (typeof requestId === 'string' && requestId) {
      try {
        await complete(requestId, failure(message));
        return;
      } catch (completionError) {
        console.error('Local Bridge completion failed', requestId, completionError);
        return;
      }
    }
    console.error('Local Bridge event rejected', message);
  }
}

export async function registerLocalBridgeListener(handlers: LocalBridgeListenerHandlers): Promise<UnlistenFn> {
  const unlistenRun = await listen<BridgeRunEvent>('bridge:run', ({ payload: request }) =>
    handleRequest(request?.requestId, async () => {
      if (!request || !validMode(request.mode) || typeof request.prompt !== 'string') {
        throw new Error('invalid bridge:run payload');
      }
      return handlers.run({
        mode: request.mode,
        prompt: request.prompt,
        providers: providersOf(request.providers),
        newSession: request.newSession === true,
      });
    }),
  );
  try {
    const unlistenNewSession = await listen<BridgeNewSessionEvent>('bridge:new-session', ({ payload: request }) =>
      handleRequest(request?.requestId, () => handlers.newSession(providersOf(request?.providers))),
    );
    return () => {
      unlistenRun();
      unlistenNewSession();
    };
  } catch (error) {
    unlistenRun();
    throw error;
  }
}
