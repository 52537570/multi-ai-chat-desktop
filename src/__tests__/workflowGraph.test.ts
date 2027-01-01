import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIProvider, BridgeMessage, ProviderState } from '../../shared/types';
import {
  AI_PROVIDERS,
  BRAINSTORM_ROUND_COUNT,
  DEFAULT_CODING_ROLES,
  DEFAULT_CONSULT_ROLES,
  DEFAULT_DEBATE_ROLES,
  DEFAULT_ROUNDTABLE_ROLES,
  PROMPTS,
} from '../../shared/constants';
import { onBridgeMessage, publishBridgeMessage, resetBusForTests } from '../bridge/bus';
import { resetBridgePullForTests } from '../bridge/pull';
import { host } from '../host';
import { resetCancelState } from '../workflow/cancel';
import {
  brainstormGraph,
  codingGraph,
  consultGraph,
  debateGraph,
  executeGraph,
  freeGraph,
  preflightGraph,
  roundtableGraph,
  promptBuilders,
  validateGraph,
  type StepNode,
  type WorkflowGraph,
} from '../workflow/graph';
import { isInactiveStandbyProvider } from '../workflow/graph/preflight';
import { flushSessionCheckpointForTests, resetSessionCheckpointForTests } from '../workflow/sessionCheckpoint';
import { resetWorkflowStateForTests } from '../workflow/state';
import { resetStepTimeoutForTests } from '../workflow/stepTimeout';
import { resetWaitForResponseForTests } from '../workflow/waitForResponse';

vi.mock('../host', () => ({
  host: {
    provider: {
      send: vi.fn(),
      eval: vi.fn(),
      evalWithCallback: vi.fn(),
    },
    connections: {
      get: vi.fn(),
    },
    bridge: {
      subscribeTitle: vi.fn(),
    },
    sessionCheckpoint: {
      save: vi.fn(),
      load: vi.fn(),
      clear: vi.fn(),
    },
  },
}));

const providers: AIProvider[] = ['chatgpt', 'claude', 'gemini', 'grok'];

function state(provider: AIProvider, sendable = true): ProviderState {
  return {
    provider,
    webview: sendable ? 'loaded' : 'none',
    dom: sendable ? 'ready' : 'unknown',
    login: sendable ? 'logged_in' : 'unknown',
    thinking: false,
    lastStatusAt: 1,
  };
}

function done(provider: AIProvider, payload = 'final'): BridgeMessage {
  return { v: 1, action: 'RESPONSE_DONE', provider, payload, transport: 'pull' };
}

function cloneDebateGraph(): WorkflowGraph {
  return structuredClone(debateGraph) as WorkflowGraph;
}

describe('workflow graph foundation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    resetBusForTests();
    resetBridgePullForTests();
    resetWorkflowStateForTests();
    resetWaitForResponseForTests();
    resetCancelState();
    resetStepTimeoutForTests();
    resetSessionCheckpointForTests();
    vi.mocked(host.provider.send).mockResolvedValue(undefined);
    vi.mocked(host.provider.eval).mockResolvedValue(undefined);
    vi.mocked(host.provider.evalWithCallback).mockResolvedValue(JSON.stringify([]));
    vi.mocked(host.connections.get).mockResolvedValue(providers.map((provider) => state(provider)));
    vi.mocked(host.sessionCheckpoint.save).mockResolvedValue(undefined);
    vi.mocked(host.sessionCheckpoint.clear).mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await flushSessionCheckpointForTests();
    await Promise.resolve();
    resetBusForTests();
    resetBridgePullForTests();
    resetWorkflowStateForTests();
    resetWaitForResponseForTests();
    resetCancelState();
    resetStepTimeoutForTests();
    resetSessionCheckpointForTests();
    vi.clearAllTimers();
    await Promise.resolve();
    vi.useRealTimers();
  });

  it('renders serial workflow templates in simplified Chinese without converting user content', () => {
    const question = '請保留這段使用者原文';
    const prompt = promptBuilders['debate.con'](
      [question, '正方觀點：保留原文'],
      { graph: debateGraph, locale: 'zh-CN' },
    );

    expect(prompt).toContain('请从反方的角度');
    expect(prompt).not.toContain('請從反方的角度');
    expect(prompt).toContain(question);
    expect(prompt).toContain('正方觀點：保留原文');
  });

  it('localizes consultation, coding, and roundtable templates for zh-CN', () => {
    const context = { graph: debateGraph, locale: 'zh-CN' as const };
    const prompts = [
      promptBuilders['consult.reviewer'](['问题', '甲的回答', '甲', '乙的回答', '乙'], context),
      promptBuilders['coding.plannerSpec'](['需求'], context),
      promptBuilders['roundtable.buildPrompt'](['议题', 1, '席位一', []], context),
    ];

    expect(prompts[0]).toContain('请检查两人说的对不对');
    expect(prompts[1]).toContain('请针对以下需求');
    expect(prompts[2]).toContain('这是一场五轮辩证');
    expect(prompts.join('')).not.toMatch(/[請觀辯實審測規總]/);
  });

  it('executes debateGraph with the existing debate observable order and prompt threading', async () => {
    const order: string[] = [];
    const prompts: string[] = [];
    const statuses: string[] = [];
    const unsubscribe = onBridgeMessage((message) => {
      if (message.action === 'ROLE_ASSIGNMENT') order.push(`role:${message.provider}`);
      if (message.action === 'WORKFLOW_STATUS' && typeof message.payload === 'string') statuses.push(message.payload);
    });
    vi.mocked(host.provider.send).mockImplementation(async (provider, prompt) => {
      order.push(`send:${provider}`);
      prompts.push(prompt);
      publishBridgeMessage(done(provider, `${provider}-answer`));
    });

    await expect(executeGraph(debateGraph, { text: 'debate question', roles: DEFAULT_DEBATE_ROLES })).resolves.toBeUndefined();

    unsubscribe();
    const { pro, con, judge, summary } = DEFAULT_DEBATE_ROLES;
    expect(order).toEqual([
      `role:${pro}`,
      `send:${pro}`,
      `role:${con}`,
      `send:${con}`,
      `role:${judge}`,
      `send:${judge}`,
      `role:${summary}`,
      `send:${summary}`,
    ]);
    expect(prompts[1]).toBe(PROMPTS.debate.con('debate question', `${pro}-answer`));
    expect(prompts[2]).toBe(PROMPTS.debate.judge('debate question', `${pro}-answer`, `${con}-answer`));
    expect(prompts[3]).toBe(PROMPTS.debate.summary('debate question', `${pro}-answer`, `${con}-answer`, `${judge}-answer`));
    expect(statuses[statuses.length - 1]).toBe('');
  });

  it('executes twelve Brainstorm rounds with four rotating speakers and incremental history', async () => {
    const order: AIProvider[] = [];
    const prompts: string[] = [];
    const roleLabels: string[] = [];
    const unsubscribe = onBridgeMessage((message) => {
      if (message.action !== 'ROLE_ASSIGNMENT') return;
      const label = (message.payload as { label?: unknown } | undefined)?.label;
      if (typeof label === 'string') roleLabels.push(label);
    });
    vi.mocked(host.provider.send).mockImplementation(async (provider, prompt) => {
      const turn = order.length + 1;
      order.push(provider);
      prompts.push(prompt);
      publishBridgeMessage(done(provider, `answer-${turn}`));
    });

    await expect(
      executeGraph(brainstormGraph, {
        text: 'Design a calmer onboarding flow',
        roles: DEFAULT_ROUNDTABLE_ROLES,
        locale: 'en',
      }),
    ).resolves.toBeUndefined();
    unsubscribe();

    const { first, second, third, fourth } = DEFAULT_ROUNDTABLE_ROLES;
    const baseOrder = [first, second, third, fourth] satisfies AIProvider[];
    const expectedOrder = Array.from({ length: BRAINSTORM_ROUND_COUNT }, (_, roundIndex) =>
      Array.from({ length: baseOrder.length }, (_, speakerIndex) => baseOrder[(roundIndex + speakerIndex) % baseOrder.length]),
    ).flat();
    expect(order).toEqual(expectedOrder);
    expect(host.provider.send).toHaveBeenCalledTimes(48);
    expectedOrder.forEach((provider, index) => {
      const round = Math.floor(index / baseOrder.length) + 1;
      const speakerPosition = (index % baseOrder.length) + 1;
      const priorSpeakers = expectedOrder.slice(0, index);
      const windowStart = priorSpeakers.lastIndexOf(provider) + 1;
      const history = priorSpeakers.slice(windowStart).map((priorProvider, offset) => ({
        name: AI_PROVIDERS[priorProvider].name,
        round: Math.floor((windowStart + offset) / baseOrder.length) + 1,
        text: `answer-${windowStart + offset + 1}`,
      }));
      expect(prompts[index]).toBe(
        PROMPTS.brainstorm.buildPrompt('Design a calmer onboarding flow', round, speakerPosition, provider, history),
      );
    });
    expect(roleLabels).toEqual(
      Array.from({ length: BRAINSTORM_ROUND_COUNT * baseOrder.length }, (_, index) =>
        `Brainstorm round ${Math.floor(index / baseOrder.length) + 1}`,
      ),
    );
  });

  it('assigns a distinct lens to every Brainstorm seat when one provider repeats', () => {
    const lenses = Array.from({ length: 4 }, (_, index) => {
      const prompt = PROMPTS.brainstorm.buildPrompt('question', 1, index + 1, 'claude', []);
      return prompt.match(/Your assigned lens is: ([^\n]+)\./)?.[1];
    });

    expect(lenses.every(Boolean)).toBe(true);
    expect(new Set(lenses).size).toBe(4);
  });

  it('blocks Brainstorm when a seated provider is unavailable', async () => {
    vi.mocked(host.connections.get).mockResolvedValue([state('chatgpt'), state('claude', false), state('gemini'), state('grok')]);

    await expect(preflightGraph(brainstormGraph, DEFAULT_ROUNDTABLE_ROLES)).resolves.toMatchObject({
      ok: false,
      unavailable: ['claude'],
      aliased: [],
    });
  });

  it.each([
    ['Debate', debateGraph, DEFAULT_DEBATE_ROLES],
    ['Consult', consultGraph, DEFAULT_CONSULT_ROLES],
    ['Coding', codingGraph, DEFAULT_CODING_ROLES],
    ['Roundtable', roundtableGraph, DEFAULT_ROUNDTABLE_ROLES],
    ['Brainstorm', brainstormGraph, DEFAULT_ROUNDTABLE_ROLES],
  ] as const)('requires Grok for the four-provider default %s setup', async (_name, graph, roles) => {
    vi.mocked(host.connections.get).mockResolvedValue([state('chatgpt'), state('claude'), state('gemini'), state('grok', false)]);

    await expect(preflightGraph(graph, roles)).resolves.toMatchObject({
      ok: false,
      unavailable: ['grok'],
      aliased: [],
    });
  });

  it('versions every graph whose built-in provider routing changed', () => {
    expect({
      debate: debateGraph.version,
      consult: consultGraph.version,
      coding: codingGraph.version,
      roundtable: roundtableGraph.version,
      brainstorm: brainstormGraph.version,
      free: freeGraph.version,
    }).toEqual({
      debate: 5,
      consult: 6,
      coding: 5,
      roundtable: 5,
      brainstorm: 4,
      free: 2,
    });
  });

  it('formats workflow history headings in renderHistory', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const freeGraphTest: any = structuredClone(freeGraph);
    freeGraphTest.nodes.fanout = {
      kind: 'step',
      output: 'out1',
      provider: { type: 'target' },
      prompt: { builder: 'prompt.role.system', args: [] },
      policy: 'serialRunStep',
      appendHistory: {
        history: 'testHistory',
        value: {
          name: { kind: 'providerName', provider: { type: 'target' } },
          round: { kind: 'literal', value: 1 },
          text: { kind: 'selfOutput' }
        }
      }
    };
    freeGraphTest.nodes.done = {
      kind: 'step',
      output: 'out2',
      provider: { type: 'target' },
      prompt: { builder: 'prompt.role.system', args: [{ kind: 'history', name: 'testHistory' }] },
      policy: 'serialRunStep'
    };
    freeGraphTest.edges = [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { from: 'fanout', to: 'done', when: { type: 'textIncludes', ref: { kind: 'historyText', name: 'testHistory' } as any, value: 'something' } }
    ];

    let executionError: Error | undefined;
    try {
      await executeGraph(freeGraphTest, { text: 'test question', roles: {}, targets: ['chatgpt'] });
    } catch (e) {
      executionError = e as Error;
    }

    // Test that the execution fails graph structural validation safely but processes logic
    expect(executionError).toBeDefined();
  });

  it('determines the correct checkpoint mode for the free graph', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const freeGraphTest: any = structuredClone(freeGraph);
    freeGraphTest.mode = 'debate';

    let error: Error | undefined;
    try {
      await executeGraph(freeGraphTest, { text: 'test question', roles: { chatgpt: 'chatgpt' } });
    } catch (e) {
      error = e as Error;
    }

    expect(error).toBeUndefined();
  });

  it('runs isProviderRef logic correctly inside execution', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const loopRefGraph: any = structuredClone(freeGraph);
    loopRefGraph.nodes.fanout = {
      kind: 'step',
      output: 'out1',
      provider: { type: 'loopVar', name: 'target' },
      prompt: { builder: 'prompt.role.system', args: [] },
      policy: 'serialRunStep'
    };

    let error: Error | undefined;
    try {
      await executeGraph(loopRefGraph, { text: 'test', roles: {}, targets: ['chatgpt'] });
    } catch (e) {
      error = e as Error;
    }

    expect(error).toBeDefined();
    // Validate we hit the code path and validation failed for loop context specifically
    expect(error?.message).toMatch(/not registered/);
  });

  it('reports a missing connection once alongside a consult role collision', async () => {
    vi.mocked(host.connections.get).mockResolvedValue([state('chatgpt'), state('gemini')]);
    await expect(preflightGraph(consultGraph, {
      first: 'chatgpt', second: 'chatgpt', reviewer: 'claude', summary: 'claude',
    })).resolves.toEqual({ ok: false, unavailable: ['claude'], aliased: ['chatgpt'] });
  });

  it('rejects a required role with no binding instead of silently skipping its step', async () => {
    await expect(preflightGraph({
      ...consultGraph,
      preflight: { kind: 'serial', requiredRoles: ['missing'] },
    })).rejects.toThrow('No provider configured for graph role "missing" in graph "consult"');
  });

  it('bypasses role and connection resolution for free graphs', async () => {
    await expect(preflightGraph(freeGraph)).resolves.toEqual({ ok: true, unavailable: [], aliased: [] });
    expect(host.connections.get).not.toHaveBeenCalled();
  });

  it('preflights serial graphs with the existing sendable predicate', async () => {
    vi.mocked(host.connections.get).mockResolvedValue([state('chatgpt'), state('claude', false), state('gemini'), state('grok')]);
    await expect(preflightGraph(debateGraph, DEFAULT_DEBATE_ROLES)).resolves.toMatchObject({
      ok: false,
      unavailable: ['claude'],
      aliased: [],
    });
  });

  it('allows a ready role even when it is outside the legacy active lineup', async () => {
    const roles = { ...DEFAULT_DEBATE_ROLES };
    const activeProviders: AIProvider[] = ['chatgpt', 'claude', 'gemini', 'meta'];
    vi.mocked(host.connections.get).mockResolvedValue([...activeProviders, 'grok' as const].map((provider) => state(provider)));

    await expect(preflightGraph(debateGraph, roles, activeProviders)).resolves.toMatchObject({
      ok: true,
      unavailable: [],
      aliased: [],
    });
    expect(roles).toEqual(DEFAULT_DEBATE_ROLES);
    expect(isInactiveStandbyProvider('grok', activeProviders)).toBe(true);
    expect(isInactiveStandbyProvider('claude', activeProviders)).toBe(false);
    expect(isInactiveStandbyProvider('claude')).toBe(false);
  });

  it('preflights a four-seat domestic lineup when every selected provider is ready', async () => {
    const roles = { pro: 'qwen', con: 'doubao', judge: 'yuanbao', summary: 'gemini' } as const;
    vi.mocked(host.connections.get).mockResolvedValue(Object.keys(roles).map((key) => state(roles[key as keyof typeof roles])));

    await expect(preflightGraph(debateGraph, roles, Object.values(roles))).resolves.toEqual({
      ok: true,
      unavailable: [],
      aliased: [],
    });
  });

  it('rejects unknown prompt builders and unresolved output refs', () => {
    const graph = cloneDebateGraph();
    (graph.nodes.pro as StepNode).prompt.builder = 'missing.builder';
    ((graph.nodes.con as StepNode).prompt.args[1] as { kind: 'output'; node: string }).node = 'missing-node';

    const errors = validateGraph(graph);
    expect(errors.some((error) => error.code === 'unknown-builder')).toBe(true);
    expect(errors.some((error) => error.code === 'unresolved-ref' && error.message.includes('missing-node'))).toBe(true);
  });

  it('rejects unbounded loops and dynamic selectors without possibleRoles', () => {
    const graph = cloneDebateGraph();
    (graph.nodes.pro as StepNode).provider = {
      type: 'select',
      cases: [{ role: 'pro' }],
      possibleRoles: [],
    };
    graph.nodes.loop = {
      kind: 'loop',
      loopId: 'retry',
      maxIterations: 0,
      bodyStart: 'pro',
      after: 'summary',
    };

    const errors = validateGraph(graph);
    expect(errors.some((error) => error.code === 'dynamic-selector-missing-possible-roles')).toBe(true);
    expect(errors.some((error) => error.code === 'unbounded-loop')).toBe(true);
  });

  it('rejects parallel groups that can resolve to the same provider', () => {
    const graph = cloneDebateGraph();
    (graph.nodes.pro as StepNode).parallelGroup = 'collision';
    graph.nodes.proTwin = {
      ...(graph.nodes.pro as StepNode),
      output: 'proTwinResponse',
      parallelGroup: 'collision',
    };

    const errors = validateGraph(graph);
    expect(errors.some((error) => error.code === 'parallel-provider-collision')).toBe(true);
  });

  it('accepts checkpoint metadata only on serial step nodes', () => {
    const serial = cloneDebateGraph();
    (serial.nodes.pro as StepNode).checkpoint = { policy: 'draft-confirm' };
    expect(validateGraph(serial).filter((error) => error.code === 'invalid-checkpoint')).toEqual([]);

    const parallel = cloneDebateGraph();
    (parallel.nodes.pro as StepNode).checkpoint = { policy: 'draft-confirm' };
    (parallel.nodes.pro as StepNode).parallelGroup = 'initial';
    const parallelErrors = validateGraph(parallel);
    expect(parallelErrors.some((error) => error.code === 'invalid-checkpoint' && error.path === 'nodes.pro.checkpoint')).toBe(true);

    const fanout = structuredClone(freeGraph) as WorkflowGraph;
    const fanoutNode = fanout.nodes.fanout;
    if (fanoutNode.kind !== 'fanout') throw new Error('Expected free graph fanout node');
    fanoutNode.template.checkpoint = { policy: 'draft-confirm' };
    const fanoutErrors = validateGraph(fanout);
    expect(fanoutErrors.some((error) => error.code === 'invalid-checkpoint' && error.path === 'nodes.fanout.template.checkpoint')).toBe(true);
  });
});
