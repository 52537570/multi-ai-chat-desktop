import { describe, expect, it } from 'vitest';
import chatgpt from '../../adapters/chatgpt.json';
import claude from '../../adapters/claude.json';
import gemini from '../../adapters/gemini.json';
import grok from '../../adapters/grok.json';
import yuanbao from '../../adapters/yuanbao.json';
import qwen from '../../adapters/qwen.json';
import doubao from '../../adapters/doubao.json';
import {
  AI_PROVIDERS,
  CHAT_MODES,
  DEFAULT_FREE_TARGET_PROVIDERS,
  DOCK_SLOT_PROVIDERS,
  OUTBOX_MAX_BYTES,
  POLL_PULL_MS,
  PROMPTS,
  PULL_MAX_DECODED_BYTES,
  SSO_ALLOWLIST_HOSTS,
} from '../../shared/constants';

describe('M0 shared constants and adapter seeds', () => {
  it('exports bridge and navigation constants from SPEC sections 6.3 and 7.3', () => {
    expect(AI_PROVIDERS.gemini.url).toBe('https://gemini.google.com');
    expect(DOCK_SLOT_PROVIDERS).toEqual(['chatgpt', 'claude', 'gemini', 'grok', 'meta', 'yuanbao', 'qwen', 'doubao']);
    expect(DEFAULT_FREE_TARGET_PROVIDERS).toEqual(['chatgpt', 'claude', 'gemini', 'grok']);
    expect(PULL_MAX_DECODED_BYTES).toBe(1_048_576);
    expect(OUTBOX_MAX_BYTES).toBe(10_485_760);
    expect(POLL_PULL_MS).toBe(500);
    expect(SSO_ALLOWLIST_HOSTS).toContain('accounts.google.com');
    expect(SSO_ALLOWLIST_HOSTS).toContain('github.com');
  });

  it('keeps original extension mode labels and prompt data available', () => {
    expect(CHAT_MODES.free).toMatchObject({
      name: '自由模式',
      description: '同時發給四家，各自獨立回答',
      icon: '⚡',
      serial: false,
    });
    expect(CHAT_MODES.coding.icon).toBe('💻');
    expect(PROMPTS.debate.pro('問題')).toBe('請從支持、贊同的角度回答以下問題，提出你最強的論點：\n\n問題');
    expect(PROMPTS.consult.first('問題')).toBe('問題');
    expect(PROMPTS.coding.plannerSpec('需求')).toContain('需求：需求');
    expect(PROMPTS.roundtable.buildPrompt('議題', 1, 'ChatGPT', [])).toContain('【第一輪・開場立論】');
  });

  it('keeps bundled adapter versions, strategies, and timing defaults', () => {
    expect(chatgpt.schemaVersion).toBe(1);
    expect(chatgpt.adapterVersion).toBe(9);
    expect(chatgpt.inputStrategy).toBe('prosemirror-paste');
    expect(chatgpt.timing.doneDelayMs).toBe(3000);
    expect(chatgpt.timing.chunkDebounceMs).toBe(800);

    expect(claude.schemaVersion).toBe(1);
    expect(claude.adapterVersion).toBe(7);
    expect(claude.responseSelectors.slice(0, 4)).toEqual([
      'article[data-testid="assistant-message"] [data-reply-words="true"] .standard-markdown',
      'article[data-testid="assistant-message"] [data-reply-words="true"] [data-ods="Prose"]',
      'article[data-testid="assistant-message"] [data-reply-words="true"]',
      '[data-testid="assistant-message"] .standard-markdown',
    ]);
    expect(claude.inputStrategy).toBe('prosemirror-paste');
    expect(claude.timing.doneDelayMs).toBe(5000);
    expect(claude.timing.chunkDebounceMs).toBe(500);

    expect(gemini.schemaVersion).toBe(1);
    expect(gemini.inputStrategy).toBe('quill-angular');
    expect(gemini.timing.doneDelayMs).toBe(4000);
    expect(gemini.timing.chunkDebounceMs).toBe(600);

    expect(grok.schemaVersion).toBe(2);
    expect(grok.inputStrategy).toBe('prosemirror-paste');
    expect(grok.timing.doneDelayMs).toBe(8000);
    expect(grok.timing.chunkDebounceMs).toBe(600);

    for (const adapter of [yuanbao, qwen, doubao]) {
      expect(adapter.schemaVersion).toBe(1);
      expect(adapter.adapterVersion).toBe(1);
      expect(adapter.inputSelectors).toContain('textarea');
      expect(adapter.inputSelectors).toContain('[contenteditable="true"]');
      expect(adapter.responseSelectors.length).toBeGreaterThan(1);
      expect(adapter.thinkingDetectors.length).toBeGreaterThan(1);
      expect(adapter.thinkingDetectors).toEqual(expect.arrayContaining(adapter.stopButtonSelectors));
    }
    expect(AI_PROVIDERS.yuanbao.name).toBe('腾讯元宝');
    expect(AI_PROVIDERS.qwen.name).toBe('通义千问');
    expect(AI_PROVIDERS.doubao.name).toBe('豆包');
  });

});
