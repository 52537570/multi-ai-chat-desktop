import { ALL_AI_PROVIDERS, AI_PROVIDERS } from '../../shared/constants';
import type { AIProvider } from '../../shared/types';
import type { Locale } from '../i18n/resolve';

export const DEFAULT_PROMPT_CHAR_LIMIT = 12_000;
export type PromptCharLimits = Partial<Record<AIProvider, number>>;

function isCharLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function normalizePromptCharLimits(value: unknown): PromptCharLimits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Partial<Record<AIProvider, unknown>>;
  const limits: PromptCharLimits = {};
  for (const provider of ALL_AI_PROVIDERS) {
    const limit = input[provider];
    if (isCharLimit(limit)) limits[provider] = limit;
  }
  return Object.keys(limits).length ? limits : undefined;
}

export function promptCharLimit(provider: AIProvider, limits?: PromptCharLimits): number {
  const override = limits?.[provider];
  return isCharLimit(override) ? override : DEFAULT_PROMPT_CHAR_LIMIT;
}

export function assertPromptWithinLimit(prompt: string, limit: number, provider: AIProvider, locale: Locale): void {
  if (prompt.length <= limit) return;
  const name = AI_PROVIDERS[provider].name;
  throw new Error(locale === 'zh-CN'
    ? `${name} 的提示词过长（${prompt.length}/${limit} 字符）。请缩短问题或编辑后的草稿。`
    : `The prompt for ${name} exceeds the message limit (${prompt.length}/${limit} characters). Shorten the question or the edited draft.`);
}

// Sections arrive in priority order. Rendering each candidate accounts for the actual
// language policy, repeated slots, section headings and separators in the final prompt.
export function fitPromptSections(
  sections: string[],
  render: (sections: string[]) => string,
  limit: number,
): { prompt: string; excerpts: string[] } {
  const full = render(sections);
  if (full.length <= limit) return { prompt: full, excerpts: sections };

  const excerpts = sections.map(() => '');
  let prompt = render(excerpts);
  for (const [index, text] of sections.entries()) {
    if (!text) continue;
    const available = limit - prompt.length;
    if (available <= 0) break;
    // Reserve a small excerpt for each earlier contribution while giving newer ones
    // first use of the bulk of the remaining space.
    const reserve = sections.slice(index + 1).reduce((sum, value) => sum + (value ? Math.min(value.length + 64, 640) : 0), 0);
    const target = limit - Math.min(reserve, Math.floor(available / 2));
    excerpts[index] = text;
    let candidate = render(excerpts);
    if (candidate.length > target) {
      excerpts[index] = excerpt(text, text.length - (candidate.length - target));
      candidate = render(excerpts);
    }
    if (candidate.length <= limit) prompt = candidate;
    else excerpts[index] = '';
  }
  return { prompt, excerpts };
}

function excerpt(text: string, limit: number): string {
  const markerWidth = `\n[已精简 ${text.length} 字]\n`.length;
  if (limit <= markerWidth + 1) return '';
  const kept = limit - markerWidth;
  const headSize = Math.ceil(kept * 0.6);
  const tailSize = kept - headSize;
  const tailStart = text.length - tailSize;
  const precedingLine = text.lastIndexOf('\n', headSize - 1);
  const followingLine = text.indexOf('\n', tailStart);
  const headEnd = precedingLine >= headSize * 0.9 ? precedingLine : headSize;
  const tailBegin = followingLine >= 0 && followingLine + 1 <= tailStart + tailSize * 0.1 ? followingLine + 1 : tailStart;
  const head = text.slice(0, headEnd).replace(/[\uD800-\uDBFF]$/, '');
  const tail = text.slice(tailBegin).replace(/^[\uDC00-\uDFFF]/, '');
  return `${head}\n[已精简 ${text.length - head.length - tail.length} 字]\n${tail}`;
}
