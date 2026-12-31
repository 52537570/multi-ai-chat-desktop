import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { AIProvider, ChatMode } from '../../shared/types';

const PROVIDERS = new Set<AIProvider>(['chatgpt', 'claude', 'gemini', 'grok']);
const MODES = new Set<ChatMode>(['free', 'debate', 'consult', 'coding', 'roundtable']);

interface BridgeRunEvent {
  requestId: string;
  mode: ChatMode;
  prompt: string;
  providers?: string[];
  newSession?: boolean;
  timeoutSec?: number;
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

export async function registerLocalBridgeListener(handlers: LocalBridgeListenerHandlers): Promise<UnlistenFn> {
  const unlistenRun = await listen<BridgeRunEvent>('bridge:run', async (event) => {
    const request = event.payload;
    const result = !request || typeof request.requestId !== 'string' || !validMode(request.mode) || typeof request.prompt !== 'string'
      ? failure('invalid bridge:run payload')
      : await handlers.run({
        mode: request.mode,
        prompt: request.prompt,
        providers: providersOf(request.providers),
        newSession: request.newSession === true,
      }).catch((error: unknown) => failure(error instanceof Error ? error.message : String(error)));
    if (request && typeof request.requestId === 'string') {
      await complete(request.requestId, result).catch(() => undefined);
    }
  });
  const unlistenNewSession = await listen<BridgeNewSessionEvent>('bridge:new-session', async (event) => {
    const request = event.payload;
    const result = !request || typeof request.requestId !== 'string'
      ? failure('invalid bridge:new-session payload')
      : await handlers.newSession(providersOf(request.providers)).catch((error: unknown) => failure(error instanceof Error ? error.message : String(error)));
    if (request && typeof request.requestId === 'string') {
      await complete(request.requestId, result).catch(() => undefined);
    }
  });
  return () => {
    unlistenRun();
    unlistenNewSession();
  };
}
