import { describe, expect, it } from 'vitest';
import { DEFAULT_FREE_TARGET_PROVIDERS, DEFAULT_STANDBY_PROVIDER } from '../../shared/constants';
import {
  DEFAULT_MODE_ROLE_ASSIGNMENTS,
  replaceModeRoleProvider,
} from '../ui/modeRoleAssignment';
import {
  activeProvidersForStandby,
  defaultSettings,
  normalizeSettings,
} from '../ui/settingsModel';

describe('optional standby provider', () => {
  it('keeps new providers available as lazy candidates and Meta AI on standby by default', () => {
    const settings = defaultSettings();

    expect(settings.standbyProvider).toBe(DEFAULT_STANDBY_PROVIDER);
    expect(activeProvidersForStandby(settings.standbyProvider)).toEqual(DEFAULT_FREE_TARGET_PROVIDERS);
    expect(settings.presentation.meta).toBe('chip');
  });

  it('repairs invalid standby values to Meta AI and excludes standby from restore-open providers', () => {
    const settings = normalizeSettings({
      standbyProvider: 'not-a-provider',
      openProviders: ['chatgpt', 'meta'],
    });

    expect(settings.standbyProvider).toBe('meta');
    expect(settings.openProviders).toEqual(['chatgpt']);
  });

  it('persists domestic providers as opt-in open candidates without changing the default four', () => {
    const settings = normalizeSettings({
      openProviders: ['yuanbao', 'qwen', 'doubao', 'meta'],
      modeRoles: { debate: { pro: 'yuanbao' } },
    });

    expect(settings.openProviders).toEqual(['yuanbao', 'qwen', 'doubao']);
    expect(activeProvidersForStandby(settings.standbyProvider)).toEqual(DEFAULT_FREE_TARGET_PROVIDERS);
    expect(settings.modeRoles.debate.pro).toBe('yuanbao');
  });

  it('normalizes an arbitrary four-provider lineup for the enabled seats', () => {
    const settings = normalizeSettings({
      enabledProviders: ['qwen', 'doubao', 'yuanbao', 'gemini'],
    });

    expect(settings.enabledProviders).toEqual(['qwen', 'doubao', 'yuanbao', 'gemini']);
  });

  it('keeps Meta AI valid in a custom collaboration role', () => {
    const settings = normalizeSettings({
      enabledProviders: ['chatgpt', 'claude', 'gemini', 'grok'],
      modeRoles: { debate: { pro: 'meta' } },
    });

    expect(settings.modeRoles.debate.pro).toBe('meta');
  });

  it('does not hide Meta AI when it is selected as an enabled seat', () => {
    const settings = normalizeSettings({
      enabledProviders: ['meta', 'claude', 'gemini', 'grok'],
    });

    expect(settings.presentation.meta).toBe('side');
  });

  it('activates Meta AI when a core provider becomes standby and repairs its workflow seats', () => {
    const settings = normalizeSettings({
      settingsSchemaVersion: 2,
      standbyProvider: 'grok',
      modeRoles: DEFAULT_MODE_ROLE_ASSIGNMENTS,
      openProviders: ['grok', 'meta'],
    });

    expect(activeProvidersForStandby(settings.standbyProvider)).toEqual([
      'chatgpt',
      'claude',
      'gemini',
      'meta',
    ]);
    expect(settings.openProviders).toEqual(['meta']);
    expect(settings.presentation.grok).toBe('chip');
    expect(settings.presentation.meta).toBe('side');
    expect(JSON.stringify(settings.modeRoles)).toContain('grok');
    for (const roles of Object.values(settings.modeRoles)) {
      expect(new Set(Object.values(roles))).toEqual(new Set(['chatgpt', 'claude', 'gemini', 'grok']));
    }
  });

  it('does not let a stale standby center consume the active provider center slot', () => {
    const settings = normalizeSettings({
      standbyProvider: 'grok',
      presentation: {
        chatgpt: 'side',
        claude: 'side',
        gemini: 'side',
        grok: 'center',
        meta: 'center',
      },
    });

    expect(settings.presentation.grok).toBe('chip');
    expect(settings.presentation.meta).toBe('center');
  });

  it('moves every seat owned by the newly selected standby to the previous standby', () => {
    const swapped = replaceModeRoleProvider(DEFAULT_MODE_ROLE_ASSIGNMENTS, 'grok', 'meta');

    expect(JSON.stringify(swapped)).not.toContain('grok');
    expect(JSON.stringify(swapped)).toContain('meta');
    expect(DEFAULT_MODE_ROLE_ASSIGNMENTS.debate.judge).toBe('grok');
  });
});
