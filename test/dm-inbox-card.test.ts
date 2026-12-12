import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 私信代答的通知卡：卡片长什么样、三个按钮各写什么、重复点击会怎样。
 * 存储与飞书写侧都换成假实现——这里钉的是「卡片只带回入站 id、动作后状态机对不对」。
 */

const store = vi.hoisted(() => ({
  settings: {} as {
    enabled?: boolean; whitelist?: string[]; peerLabels?: Record<string, string>;
    pausedPeers?: string[];
  },
  ledger: [] as Array<Record<string, unknown>>,
  /** 配置写盘结果：用来演「台账写进去了、配置没写进去」这类半截失败。 */
  settingsWriteOk: true,
  ledgerWriteOk: true,
}));

vi.mock('../src/services/dm-agent-reply-store.js', () => ({
  readDmAgentReplySettings: () => ({ enabled: true, whitelist: ['ou_friend'], ...store.settings }),
  readDmAgentReplyLedger: () => store.ledger,
  updateDmAgentReplySettings: (patch: Record<string, unknown>) => {
    if (!store.settingsWriteOk) return false;
    Object.assign(store.settings, patch);
    return true;
  },
  appendDmAgentReplyLedger: (entry: Record<string, unknown>) => {
    if (!store.ledgerWriteOk) return false;
    store.ledger = [entry, ...store.ledger];
    return true;
  },
}));

const sent = vi.hoisted(() => ({ cards: [] as Array<Record<string, unknown>> }));

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    sendUserMessageReceipt: async (
      larkAppId: string, openId: string, content: string, msgType = 'text', uuid?: string,
    ) => {
      sent.cards.push({ larkAppId, openId, content, msgType, uuid });
      return { messageId: 'om_card', chatId: 'oc_dm' };
    },
  };
});

import {
  applyDmDraftCardOp,
  buildDmDraftCard,
  draftCardIdempotencyKey,
  sendDmDraftCard,
} from '../src/im/lark/dm-inbox-card.js';

function drafted(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ts: Date.now(),
    sender: 'ou_friend',
    inbound: '这个接口几点能好',
    confirmed: false,
    result: 'drafted',
    messageId: 'om_inbound',
    dmChatId: 'oc_dm_friend',
    ...overrides,
  };
}

function build(value: string): Record<string, any> {
  return JSON.parse(value);
}

beforeEach(() => {
  store.settings = {};
  store.ledger = [];
  store.settingsWriteOk = true;
  store.ledgerWriteOk = true;
  sent.cards = [];
});

describe('草稿通知卡', () => {
  it('待处理卡带三个按钮：丢弃 / 静音此人 / 已知，只带入站 id', () => {
    const card = build(buildDmDraftCard({
      senderLabel: 'zhang@example.com',
      inbound: '这个接口几点能好',
      whenText: '2026/12/12 21:00:00',
      key: 'om_inbound',
    }));
    const actions = card.elements.find((element: any) => element.tag === 'action').actions;
    expect(actions.map((button: any) => button.value.op)).toEqual(['drop', 'pause', 'ack']);
    expect(actions.every((button: any) => button.value.key === 'om_inbound')).toBe(true);
    expect(actions.every((button: any) => button.value.action === 'dm_draft_card')).toBe(true);
    expect(JSON.stringify(card)).toContain('zhang@example.com');
  });

  it('同事原文按 markdown 转义，超长截断——卡片不是让不可信文本渲染成链接/标题的地方', () => {
    const card = build(buildDmDraftCard({
      senderLabel: 'ou_friend',
      inbound: `[点我](https://evil.example) ${'*not bold* '.repeat(80)}`,
      whenText: '2026/12/12 21:00:00',
      key: 'om_inbound',
    }));
    // 卡片正文是 JSON 字符串，所以要解出来看渲染用的 markdown：转义与截断都在那里。
    const markdown: string = card.elements[0].content;
    expect(markdown).toContain('\\*not bold\\*');
    // 链接语法被拆掉：方括号全角化，`](` 不再成立。
    expect(markdown).toContain('［点我］');
    expect(markdown).not.toContain('](');
    expect(markdown.endsWith('…')).toBe(true);
    expect(markdown.length).toBeLessThan(1200);
  });

  it('已处理的卡没有按钮，状态文案区分丢弃 / 静音 / 已知', () => {
    for (const [state, text] of [
      ['dropped', '已丢弃'],
      ['paused', '已临时接管'],
      ['acked', '不再提醒'],
    ] as const) {
      const card = buildDmDraftCard({
        senderLabel: 'ou_friend', inbound: 'x', whenText: 't', key: 'om_inbound', state,
      });
      expect(card).toContain(text);
      expect(card).not.toContain('"tag":"action"');
    }
  });

  it('发卡走 interactive 消息，uuid 按入站 id 去重', async () => {
    await sendDmDraftCard('app-x', 'ou_owner', {
      senderLabel: 'ou_friend', inbound: 'x', whenText: 't', key: 'om_inbound',
    });
    expect(sent.cards).toHaveLength(1);
    expect(sent.cards[0]).toMatchObject({
      larkAppId: 'app-x', openId: 'ou_owner', msgType: 'interactive', uuid: 'dm-draft-card-om_inbound',
    });
  });

  it('提醒卡与首卡不是同一个幂等键——同 uuid 会被飞书当重复请求吞掉', async () => {
    const input = { senderLabel: 'ou_friend', inbound: 'x', whenText: 't', key: 'om_inbound' };
    await sendDmDraftCard('app-x', 'ou_owner', input);
    await sendDmDraftCard('app-x', 'ou_owner', input, 'remind');
    expect(sent.cards).toHaveLength(2);
    expect(sent.cards[1].uuid).toBe('dm-draft-remind-om_inbound');
    expect(sent.cards[1].uuid).not.toBe(sent.cards[0].uuid);
  });

  it('入站 id 再长，幂等键也不超出飞书 uuid 的 50 字上限', () => {
    const key = `om_${'x'.repeat(80)}`;
    for (const purpose of ['card', 'remind'] as const) {
      const uuid = draftCardIdempotencyKey(purpose, key);
      expect(uuid.length).toBeLessThanOrEqual(50);
      expect(uuid.startsWith(`dm-draft-${purpose}-`)).toBe(true);
    }
    // 首卡与提醒卡即使都走了摘要，也不能撞在一起。
    expect(draftCardIdempotencyKey('card', key)).not.toBe(draftCardIdempotencyKey('remind', key));
  });
});

describe('卡片按钮的状态机', () => {
  it('丢弃写 declined + owner_dropped，草稿从待办里消失', () => {
    store.ledger = [drafted()];
    const outcome = applyDmDraftCardOp('om_inbound', 'drop');
    expect(outcome).toMatchObject({ ok: true, pausedPeer: false });
    expect(store.ledger[0]).toMatchObject({
      result: 'declined', confirmed: true, error: 'owner_dropped', sourceMessageId: 'om_inbound',
    });
  });

  it('同一人连续两次丢，第二次顺手转临时接管', () => {
    store.ledger = [drafted({ messageId: 'om_1' })];
    applyDmDraftCardOp('om_1', 'drop');
    store.ledger = [drafted({ messageId: 'om_2' }), ...store.ledger];
    const second = applyDmDraftCardOp('om_2', 'drop');
    expect(second).toMatchObject({ ok: true, pausedPeer: true });
    expect(store.settings.pausedPeers).toEqual(['ou_friend']);
  });

  it('静音此人只动名单，不落「丢弃」结论', () => {
    store.ledger = [drafted()];
    const outcome = applyDmDraftCardOp('om_inbound', 'pause');
    expect(outcome).toMatchObject({ ok: true, pausedPeer: true });
    expect(store.settings.pausedPeers).toEqual(['ou_friend']);
    expect(store.ledger[0]).toMatchObject({ result: 'declined', confirmed: true });
    expect(store.ledger[0]).not.toHaveProperty('error');
  });

  it('已知只写 reminded：草稿仍在待办里，但心跳不会再来', () => {
    store.ledger = [drafted()];
    const outcome = applyDmDraftCardOp('om_inbound', 'ack');
    expect(outcome.ok).toBe(true);
    expect(store.ledger[0]).toMatchObject({ result: 'reminded', confirmed: false, sourceMessageId: 'om_inbound' });
    expect(store.ledger.some(entry => entry.result === 'declined')).toBe(false);
  });

  it('重复点击 / 已发出的草稿：回 missing，不再写第二行', () => {
    store.ledger = [drafted()];
    applyDmDraftCardOp('om_inbound', 'drop');
    const before = store.ledger.length;
    expect(applyDmDraftCardOp('om_inbound', 'drop')).toEqual({ ok: false, reason: 'missing' });
    expect(store.ledger).toHaveLength(before);
  });

  it('已发出去的草稿不认按钮：卡片是旧的也不能替本人再发一遍', () => {
    store.ledger = [
      { ts: Date.now(), sender: 'ou_friend', inbound: 'x', outbound: 'y', confirmed: true, result: 'sent', messageId: 'om_out', sourceMessageId: 'om_inbound' },
      drafted(),
    ];
    expect(applyDmDraftCardOp('om_inbound', 'pause')).toEqual({ ok: false, reason: 'missing' });
  });

  it('静音时配置没写进去就回 write_failed，草稿也不收口——别让「已处理」和「没静音」各说各话', () => {
    store.ledger = [drafted()];
    store.settingsWriteOk = false;
    const outcome = applyDmDraftCardOp('om_inbound', 'pause');
    expect(outcome).toMatchObject({ ok: false, reason: 'write_failed' });
    expect(store.ledger).toHaveLength(1);
    expect(store.ledger[0]).toMatchObject({ result: 'drafted' });
    expect(store.settings.pausedPeers).toBeUndefined();
  });

  it('丢弃时自动接管的配置没写进去：草稿照丢，但不谎称已接管', () => {
    store.ledger = [
      drafted({ messageId: 'om_new' }),
      {
        ts: Date.now() - 60_000, sender: 'ou_friend', inbound: '旧的一条',
        confirmed: true, result: 'declined', error: 'owner_dropped', sourceMessageId: 'om_old',
      },
    ];
    store.settingsWriteOk = false;
    const outcome = applyDmDraftCardOp('om_new', 'drop');
    expect(outcome).toMatchObject({ ok: true, pausedPeer: false });
    expect(store.ledger[0]).toMatchObject({ result: 'declined', error: 'owner_dropped', sourceMessageId: 'om_new' });
    expect(store.settings.pausedPeers).toBeUndefined();
  });
});
