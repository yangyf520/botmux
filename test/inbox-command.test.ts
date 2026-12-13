import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `/inbox` 的命令面行为：开关、名单增删、草稿列表、代发、清台账。
 * 存储与飞书写侧都换成假实现——这里要钉的是「哪个子命令写了什么、有没有替本人发出去」，
 * 接口细节由 dm-inbox-owner / dm-agent-reply-store 各自的测试守。
 */

const store = vi.hoisted(() => {
  // 字段可选：各用例只写自己关心的那几个，不必把 denyTopics 抄一遍。
  const settings: {
    enabled: boolean; whitelist: string[]; denyTopics?: string[];
    quietStartMin?: number; quietEndMin?: number; peerLabels?: Record<string, string>;
    expiresAtSec?: number; pausedPeers?: string[]; allowUnsandboxed?: boolean;
    unsafeAllowUntilSec?: number;
    remindAfterMin?: number;
  } = { enabled: false, whitelist: [] };
  return {
    settings,
    ledger: [] as Array<Record<string, unknown>>,
    patches: [] as Array<Record<string, unknown>>,
    clearCalls: 0,
    /** 台账写盘结果：用来演「消息发出去了、记录没落盘」这种半截失败。 */
    ledgerWriteOk: true,
  };
});

vi.mock('../src/services/dm-agent-reply-store.js', () => ({
  readDmAgentReplySettings: () => ({ ...store.settings, whitelist: [...store.settings.whitelist] }),
  updateDmAgentReplySettings: (patch: Record<string, unknown>) => {
    store.patches.push(patch);
    Object.assign(store.settings, patch);
    return true;
  },
  readDmAgentReplyLedger: () => store.ledger,
  appendDmAgentReplyLedger: (entry: Record<string, unknown>) => {
    if (!store.ledgerWriteOk) return false;
    store.ledger = [entry, ...store.ledger];
    return true;
  },
  clearDmAgentReplyLedger: () => {
    store.clearCalls += 1;
    store.ledger = [];
    return true;
  },
}));

const dmPure = vi.hoisted(() => {
  const keyCalls: Array<{ sourceMessageId: string; text: string }> = [];
  return {
    /** 与 `openDmDrafts` 同口径：`drafted` 且带落点、没有被结论行收口。 */
    openDrafts: (entries: Array<Record<string, unknown>>): Array<Record<string, unknown>> => {
      const settled = new Set(entries
        .filter(e => typeof e.sourceMessageId === 'string'
          && (e.result === 'sent' || e.result === 'declined' || e.result === 'recalled'))
        .map(e => e.sourceMessageId as string));
      return entries.filter(e => e.result === 'drafted' && !!e.dmChatId
        && !(typeof e.messageId === 'string' && settled.has(e.messageId)));
    },
    /** 连败口径：`drafted`/`reminded` 跳过，只认「本人丢弃」（`owner_dropped`）。 */
    dropStreak: (entries: Array<Record<string, unknown>>, senderId: string): number => {
      const target = senderId.trim().toLowerCase();
      let streak = 0;
      for (const entry of entries) {
        if (String(entry.sender ?? '').trim().toLowerCase() !== target) continue;
        if (entry.result === 'drafted' || entry.result === 'reminded') continue;
        if (entry.result !== 'declined' || entry.confirmed !== true || entry.error !== 'owner_dropped') break;
        streak += 1;
      }
      return streak;
    },
    /** 幂等键的假实现：算法与真实现一致；顺手记下入参，验证命令把正文也算进去了。 */
    keyCalls,
    replyKey: (sourceMessageId: string, text: string): string => {
      keyCalls.push({ sourceMessageId, text });
      let hash = 0x811c9dc5;
      const seed = `${sourceMessageId}\u0000${text}`;
      for (let i = 0; i < seed.length; i += 1) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return `dm-reply-${hash.toString(36)}`;
    },
  };
});

const owner = vi.hoisted(() => ({
  accessToken: 'u-token' as string | undefined,
  sendResult: { ok: true, messageId: 'om_outbound' } as unknown,
  sends: [] as Array<Record<string, unknown>>,
  /** 发送前置核对的结果；纯函数用真实现的等价逻辑，网络那两道直接给结论。 */
  draftCheck: { ok: true } as Record<string, unknown>,
  deletes: [] as string[],
  deleteResult: { ok: true } as Record<string, unknown>,
}));

vi.mock('../src/im/lark/dm-inbox-owner.js', () => ({
  resolveDmOwnerAccessToken: async () => owner.accessToken,
  sendOwnerDirectMessage: async (input: Record<string, unknown>) => {
    owner.sends.push(input);
    return owner.sendResult;
  },
  checkDmDraftStillValid: async () => owner.draftCheck,
  deleteOwnerDirectMessage: async (input: { messageId: string }) => {
    owner.deletes.push(input.messageId);
    return owner.deleteResult;
  },
  formatDmPeer: (sender: string, labels?: Record<string, string>) => labels?.[sender]?.trim() || sender,
  // 与真实现同口径：命中凭证类形状就拦。真规则由 dm-inbox-owner 自己的用例钉。
  scanDmOutboundRisk: (text: string) => (text.includes('sk-') ? { risk: 'secret', label: '密钥或令牌' } : {}),
  // 与真实现同口径：4 小时保鲜期。真函数的行为由 dm-inbox-owner 自己的用例钉。
  DM_DRAFT_TTL_MS: 4 * 60 * 60 * 1000,
  dmDraftExpired: (draftTs: number, nowMs: number) => nowMs - draftTs > 4 * 60 * 60 * 1000,
  toPlainDmText: (text: string) => text,
  dmManualDropStreak: dmPure.dropStreak,
  dmReplyIdempotencyKey: dmPure.replyKey,
  openDmDrafts: dmPure.openDrafts,
  dmSandboxVerdict: (sandbox: unknown, allow: boolean | undefined, untilSec?: number, nowSec?: number) => {
    const engaged = sandbox === true || sandbox === 'oncall' || sandbox === 'scratch';
    if (engaged) return 'restricted';
    if (allow !== true) return 'refused';
    const now = nowSec ?? Math.floor(Date.now() / 1000);
    if (untilSec !== undefined && untilSec <= now) return 'refused';
    return 'explicitly-allowed';
  },
  DM_DEFAULT_DENY_TOPICS: [
    '转账', '汇款', '借钱', '付款', '密码', '验证码', '身份证', '银行卡', '工资', '合同', '签字', '报销',
  ],
  dmSearchRemediation: () => '/login --scope search:message im:message',
}));

/**
 * 标识解析的假实现：`ou_` 直通，表里的邮箱 / 手机号能解成人，其余进 definitiveMisses。
 * 真实现走 `resolveAllowedUsersWithMap`（通讯录 API），命令层只该管「解不出来时别开启」。
 */
const directory = vi.hoisted(() => ({
  byIdentifier: { 'zhang@example.com': 'ou_zhangsan', '13800000000': 'ou_lisi' } as Record<string, string>,
  failNext: false,
}));

const cardOps = vi.hoisted(() => ({ calls: [] as Array<{ key: string; op: string }> }));

vi.mock('../src/im/lark/dm-inbox-card.js', () => ({
  // 与真实现同口径的状态机（drop 计入连败、pause 只接管、ack 只压提醒），
  // 真实现由 dm-inbox-card 自己的用例钉。
  applyDmDraftCardOp: (key: string, op: 'drop' | 'pause' | 'ack') => {
    cardOps.calls.push({ key, op });
    const draft = dmPure.openDrafts(store.ledger).find(entry => entry.messageId === key);
    if (!draft) return { ok: false, reason: 'missing' };
    store.ledger = [{
      ts: Date.now(),
      sender: draft.sender,
      inbound: draft.inbound,
      confirmed: op !== 'ack',
      result: op === 'ack' ? 'reminded' : 'declined',
      sourceMessageId: key,
      ...(op === 'drop' ? { error: 'owner_dropped' } : {}),
    }, ...store.ledger];
    const pausedPeerSet = new Set(store.settings.pausedPeers ?? []);
    let pausedPeer = false;
    if (op === 'pause' && !pausedPeerSet.has(String(draft.sender))) {
      pausedPeerSet.add(String(draft.sender));
      Object.assign(store.settings, { pausedPeers: [...pausedPeerSet] });
      pausedPeer = true;
    }
    if (op === 'drop' && dmPure.dropStreak(store.ledger, String(draft.sender)) >= 2
      && !pausedPeerSet.has(String(draft.sender))) {
      pausedPeerSet.add(String(draft.sender));
      Object.assign(store.settings, { pausedPeers: [...pausedPeerSet] });
      pausedPeer = true;
    }
    return { ok: true, sender: draft.sender, senderLabel: draft.sender, inbound: draft.inbound, draftTs: draft.ts, pausedPeer };
  },
}));

vi.mock('../src/im/lark/client.js', () => ({
  resolveAllowedUsersWithMap: async (_app: string, raw: string[]) => {
    const map = new Map<string, string>();
    const definitiveMisses: string[] = [];
    for (const item of raw) {
      if (item.startsWith('ou_')) map.set(item, item);
      else if (directory.byIdentifier[item]) map.set(item, directory.byIdentifier[item]);
      else definitiveMisses.push(item);
    }
    return {
      resolved: [...map.values()],
      map,
      entryStatus: new Map(),
      definitiveMisses,
      errored: definitiveMisses.length > 0 && directory.failNext,
    };
  },
}));

import { dmInboxCommandAllowed, handleInboxCommand } from '../src/im/lark/inbox-command.js';

async function run(raw: string, chatType = 'p2p', agentDraft?: () => string | undefined): Promise<string[]> {
  const replies: string[] = [];
  await handleInboxCommand({
    raw,
    larkAppId: 'app-x',
    ownerOpenId: 'ou_owner',
    chatType,
    ...(agentDraft ? { agentDraft } : {}),
    reply: async text => { replies.push(text); },
  });
  return replies;
}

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

beforeEach(() => {
  store.settings = { enabled: false, whitelist: [] };
  store.ledger = [];
  store.patches = [];
  store.clearCalls = 0;
  directory.byIdentifier = { 'zhang@example.com': 'ou_zhangsan', '13800000000': 'ou_lisi' };
  directory.failNext = false;
  owner.accessToken = 'u-token';
  owner.sendResult = { ok: true, messageId: 'om_outbound' };
  owner.sends = [];
  owner.draftCheck = { ok: true };
  owner.deletes = [];
  owner.deleteResult = { ok: true };
  store.ledgerWriteOk = true;
  dmPure.keyCalls.length = 0;
});

describe('私信代答命令', () => {
  it('群聊里一律回绝：命令会回显同事私信原文，不能落进群', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const replies = await run('list', 'group');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('只能在与我（bot）的单聊里用');
    // 一条都没读：回绝不只挡在嘴上，也不该顺手把台账遍出去。
    expect(replies.join('\n')).not.toContain('ou_friend');
  });

  it('取不到会话类型时按群处理', async () => {
    expect(dmInboxCommandAllowed(undefined)).toBe(false);
    expect(dmInboxCommandAllowed('group')).toBe(false);
    expect(dmInboxCommandAllowed('p2p')).toBe(true);
  });

  it('on 带名单时同时写启用与名单，并补上默认禁答词', async () => {
    const replies = await run('on ou_alice ou_bobby');
    expect(store.settings).toMatchObject({ enabled: true, whitelist: ['ou_alice', 'ou_bobby'] });
    expect(store.settings.denyTopics).toContain('转账');
    expect(store.settings.denyTopics).toContain('验证码');
    expect(replies.join('\n')).toContain('白名单 2 人');
    expect(replies.join('\n')).toContain('默认禁答词');
  });

  it('已有自定义词表时 on 不碰它', async () => {
    store.settings = { enabled: false, whitelist: [], denyTopics: ['调薪'] };
    const replies = await run('on ou_alice');
    expect(store.settings.denyTopics).toEqual(['调薪']);
    expect(replies.join('\n')).not.toContain('默认禁答词');
  });

  it('on 追加而非覆盖：已在名单里的人不会被一句新命令抹掉', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    await run('on ou_bobby');
    expect(store.settings.whitelist).toEqual(['ou_alice', 'ou_bobby']);
  });

  it('on 不带名单且名单为空时不落盘——空名单等于没有授权对象', async () => {
    const replies = await run('on');
    expect(store.patches).toHaveLength(0);
    expect(store.settings.enabled).toBe(false);
    expect(replies.join('\n')).toContain('/inbox on');
  });

  it('on 收邮箱：存进名单的是解出来的 ou_，不是人打的邮箱', async () => {
    await run('on zhang@example.com');
    expect(store.settings).toMatchObject({ enabled: true, whitelist: ['ou_zhangsan'] });
  });

  it('on 收手机号同样能开——人不记得 ou_ 但记得号码', async () => {
    await run('on 13800000000');
    expect(store.settings.whitelist).toEqual(['ou_lisi']);
  });

  it('一个人都解不出来时不开启，并把没认出来的原词回给人', async () => {
    const replies = await run('on nobody@example.com');
    expect(store.patches).toHaveLength(0);
    expect(store.settings.enabled).toBe(false);
    expect(replies.join('\n')).toContain('nobody@example.com');
  });

  it('rm 用当初那个邮箱也能删', async () => {
    store.settings = { enabled: true, whitelist: ['ou_zhangsan'] };
    await run('rm zhang@example.com');
    expect(store.settings.whitelist).toEqual([]);
  });

  it('通讯录查询失败不当成「没这个人」——不开启，回的是稍后再试', async () => {
    directory.failNext = true;
    const replies = await run('on ghost@example.com');
    expect(store.patches).toHaveLength(0);
    expect(replies.join('\n')).toContain('通讯录');
  });

  it('rm 只摘掉点名的那个人', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice', 'ou_bobby'] };
    await run('rm ou_alice');
    expect(store.settings.whitelist).toEqual(['ou_bobby']);
  });

  it('rm 把名单清空时告知轮询不会再代答', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    const replies = await run('rm ou_alice');
    expect(store.settings.whitelist).toEqual([]);
    expect(replies.join('\n')).toContain('轮询不会再代答');
  });

  it('off 只关开关，名单与台账都留着', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    await run('off');
    expect(store.patches).toEqual([{ enabled: false }]);
    expect(store.settings.whitelist).toEqual(['ou_alice']);
    expect(store.clearCalls).toBe(0);
  });

  it('clear 清台账但不动开关', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    await run('clear');
    expect(store.clearCalls).toBe(1);
    expect(store.ledger).toEqual([]);
    expect(store.patches).toHaveLength(0);
  });

  it('未开启时 status 先教怎么开，不去查授权', async () => {
    const replies = await run('status');
    expect(replies.join('\n')).toContain('/inbox on');
    expect(owner.sends).toHaveLength(0);
  });

  it('已开启但没授权时 status 回授权指令', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    owner.accessToken = undefined;
    const replies = await run('status');
    expect(replies.join('\n')).toContain('/login --scope search:message im:message');
  });

  it('list 用从 1 开始的编号，与 send 的入参同一口径', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted({ inbound: '第一条' }), drafted({ inbound: '第二条', messageId: 'om_b' })];
    const replies = await run('list');
    const lines = replies.join('\n').split('\n');
    expect(lines[1]).toContain('第一条');
    expect(lines[1].startsWith('1. ')).toBe(true);
    expect(lines[2].startsWith('2. ')).toBe(true);
    expect(lines[2]).toContain('第二条');
  });

  it('send 把正文发进编号那条草稿对应的同事单聊，并记一条已确认台账', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const replies = await run('send 1 下午三点前给你');
    expect(owner.sends).toHaveLength(1);
    // 幂等键按「哪条私信 + 最终正文」算：同一条重复回 send 不会发两遍，
    // 改过正文再发也不会被飞书当成重复请求吞掉。真算法由 dm-inbox-owner 的用例钉。
    expect(dmPure.keyCalls).toEqual([{ sourceMessageId: 'om_inbound', text: '下午三点前给你' }]);
    expect(owner.sends[0]).toMatchObject({
      larkAppId: 'app-x',
      ownerOpenId: 'ou_owner',
      chatId: 'oc_dm_friend',
      text: '下午三点前给你',
      uuid: dmPure.replyKey('om_inbound', '下午三点前给你'),
    });
    expect(store.ledger[0]).toMatchObject({ result: 'sent', confirmed: true, outbound: '下午三点前给你' });
    expect(replies.join('\n')).toContain('已以你本人身份发出');
  });

  it('send 省略正文时直接发代答会话里的最新回复，回执标明正文来源', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const replies = await run('send 1', 'p2p', () => '下午三点前给你');
    expect(owner.sends).toHaveLength(1);
    expect(owner.sends[0]).toMatchObject({ text: '下午三点前给你', chatId: 'oc_dm_friend' });
    expect(store.ledger[0]).toMatchObject({ result: 'sent', outbound: '下午三点前给你' });
    expect(replies.join('\n')).toContain('取自代答会话');
  });

  it('send 省略正文但正文里含凭证时仍被出站体检拦下', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const replies = await run('send 1', 'p2p', () => 'token 是 sk-abcdefghijklmnopqrst');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('已拦下');
  });

  it('send 省略正文但在途草稿不止一条时拒绝，要求本人带上正文', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [
      drafted(),
      drafted({ ts: Date.now() + 1000, messageId: 'om_inbound_2', inbound: '明天能发版吗' }),
    ];
    const replies = await run('send 1', 'p2p', () => '下午三点前给你');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('不止一条');
  });

  it('send 省略正文但取不到会话回复时退回带正文的用法', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const replies = await run('send 1');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('可以省略正文');
  });

  it('send 改了正文再发一次，幂等键跟着变——否则新正文会被飞书按重复请求吞掉', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    // 消息发出去了但台账没落盘：草稿仍在列表里，本人会改一句再发。
    store.ledgerWriteOk = false;
    const first = await run('send 1 下午三点前给你');
    expect(first.join('\n')).toContain('台账没写进去');
    store.ledgerWriteOk = true;
    await run('send 1 改成明天上午给你');
    expect(owner.sends).toHaveLength(2);
    expect(owner.sends[1].uuid).not.toBe(owner.sends[0].uuid);
  });

  it('send 编号越界时不发、也不写台账', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const before = store.ledger.length;
    const replies = await run('send 7 正文');
    expect(owner.sends).toHaveLength(0);
    expect(store.ledger).toHaveLength(before);
    expect(replies.join('\n')).toContain('编号无效');
  });

  it('send 在没有授权时不撞接口，回的是授权指令', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    owner.accessToken = undefined;
    const replies = await run('send 1 正文');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('/login --scope search:message im:message');
  });

  it('send 遇到接口失败时回失败分类，不谎报已发出', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    owner.sendResult = { ok: false, kind: 'api', code: 230002, detail: 'bot not in chat' };
    const replies = await run('send 1 正文');
    expect(store.ledger[0].result).toBe('drafted');
    expect(replies.join('\n')).toContain('发送失败');
    expect(replies.join('\n')).not.toContain('已以你本人身份发出');
  });

  it('send 拒绝过期草稿：放了几小时的回复已经不对味', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted({ ts: Date.now() - 5 * 60 * 60 * 1000 })];
    const replies = await run('send 1 下午三点前给你');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('已过期');
  });

  it('list 把过期草稿标出来，但编号保持不变', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [
      drafted({ inbound: '刚来的' }),
      drafted({ inbound: '五小时前的', ts: Date.now() - 5 * 60 * 60 * 1000 }),
    ];
    const replies = await run('list');
    const lines = replies.join('\n').split('\n');
    expect(lines[2]).toContain('[已过期]');
    expect(lines[2].startsWith('2. ')).toBe(true);
    expect(lines[1]).not.toContain('[已过期]');
  });

  it('deny add 追加去重后落盘，顿号与逗号都能切', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'], denyTopics: ['工资'] };
    const replies = await run('deny add offer、调薪，offer');
    expect(store.settings.denyTopics).toEqual(['工资', 'offer', '调薪']);
    expect(replies.join('\n')).toContain('现有 3 条');
  });

  it('deny rm 只删指定词，其余保留', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'], denyTopics: ['工资', 'offer'] };
    const replies = await run('deny rm offer');
    expect(store.settings.denyTopics).toEqual(['工资']);
    expect(replies.join('\n')).toContain('现有 1 条');
  });

  it('deny 不带参数列出清单，空清单给出加词提示', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'], denyTopics: ['工资', 'offer'] };
    const listed = await run('deny');
    expect(listed.join('\n')).toContain('1. 工资');
    store.settings.denyTopics = [];
    const empty = await run('deny');
    expect(empty.join('\n')).toContain('禁答清单为空');
  });

  it('status 报出禁答条数', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'], denyTopics: ['工资', 'offer'] };
    const replies = await run('status');
    expect(replies.join('\n')).toContain('禁答话题：2 条');
  });

  it('on 记住邮箱标签，list 显示人话而不是 ou_', async () => {
    await run('on zhang@example.com');
    expect(store.settings.peerLabels).toEqual({ ou_zhangsan: 'zhang@example.com' });
    store.ledger = [drafted({ sender: 'ou_zhangsan' })];
    const lines = await run('list');
    expect(lines.join('\n')).toContain('zhang@example.com');
  });

  it('rm 同时清掉对应的标签', async () => {
    store.settings = {
      enabled: true, whitelist: ['ou_zhangsan'], peerLabels: { ou_zhangsan: 'zhang@example.com' },
    };
    await run('rm zhang@example.com');
    expect(store.settings.whitelist).toEqual([]);
    expect(store.settings.peerLabels).toEqual({});
  });

  it('recall 以本人身份撤回已发出的那条，并记一行 recalled', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [{
      ts: Date.now(), sender: 'ou_alice', inbound: '问一下', outbound: '明天给你',
      confirmed: true, result: 'sent', messageId: 'om_sent1', dmChatId: 'oc_dm_friend',
    }];
    const replies = await run('recall 1');
    expect(owner.deletes).toEqual(['om_sent1']);
    expect(store.ledger[0]).toMatchObject({ result: 'recalled', messageId: 'om_sent1' });
    expect(replies.join('\n')).toContain('已撤回');
  });

  it('recall 不带编号列出发过的，编号越界直接拒绝且不删', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [{
      ts: Date.now(), sender: 'ou_alice', inbound: '问一下', outbound: '明天给你',
      confirmed: true, result: 'sent', messageId: 'om_sent1',
    }];
    const listed = await run('recall');
    expect(listed.join('\n')).toContain('明天给你');
    const bad = await run('recall 9');
    expect(bad.join('\n')).toContain('编号无效');
    expect(owner.deletes).toEqual([]);
  });

  it('quiet 设置跨零点区间，off 关闭，写坏的值不落盘', async () => {
    const set = await run('quiet 22:00-08:00');
    expect(store.settings).toMatchObject({ quietStartMin: 1320, quietEndMin: 480 });
    expect(set.join('\n')).toContain('22:00–08:00');
    await run('quiet off');
    expect(store.settings).toMatchObject({ quietStartMin: 0, quietEndMin: 0 });
    const bad = await run('quiet 25:99-08:00');
    expect(bad.join('\n')).toContain('用法');
  });

  it('expire 设分钟数、off 取消，坏值不落盘', async () => {
    const set = await run('expire 120');
    const expiresAtSec = store.settings.expiresAtSec!;
    expect(expiresAtSec).toBeGreaterThan(Math.floor(Date.now() / 1000) + 110 * 60);
    expect(set.join('\n')).toContain('自动停止代答');
    const bad = await run('expire 0');
    expect(bad.join('\n')).toContain('用法');
    await run('expire off');
    expect(store.settings.expiresAtSec).toBe(0);
  });

  it('remind 设分钟数、off 关闭，坏值不落盘', async () => {
    store.settings = { enabled: true, whitelist: ['ou_friend'] };
    expect((await run('remind')).join('\n')).toContain('没有心跳提醒');
    const set = await run('remind 30');
    expect(set.join('\n')).toContain('30 分钟');
    expect(store.settings.remindAfterMin).toBe(30);
    const status = await run('status');
    expect(status.join('\n')).toContain('心跳提醒：30 分钟后');
    await run('remind off');
    expect(store.settings.remindAfterMin).toBe(0);
    store.patches = [];
    const bad = await run('remind 0');
    expect(bad.join('\n')).toContain('用法');
    expect(store.patches).toHaveLength(0);
  });

  it('expire 已过期时 status 不再显示到期时刻', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'], expiresAtSec: Math.floor(Date.now() / 1000) - 10 };
    const shown = await run('expire');
    expect(shown.join('\n')).toContain('没有定时自关闭');
  });

  it('pause 让某人留在名单但被接管，resume 恢复', async () => {
    store.settings = { enabled: true, whitelist: ['ou_zhangsan'], peerLabels: { ou_zhangsan: 'zhang@example.com' } };
    await run('pause zhang@example.com');
    expect(store.settings.pausedPeers).toEqual(['ou_zhangsan']);
    expect(store.settings.whitelist).toEqual(['ou_zhangsan']);
    const listed = await run('pause');
    expect(listed.join('\n')).toContain('zhang@example.com');
    await run('resume zhang@example.com');
    expect(store.settings.pausedPeers).toEqual([]);
  });

  it('rm 把临时接管标记一起清掉：加回来时不该还挂着「不代答」', async () => {
    store.settings = {
      enabled: true,
      whitelist: ['ou_zhangsan', 'ou_lisi'],
      peerLabels: { ou_zhangsan: 'zhang@example.com', ou_lisi: '13800000000' },
      pausedPeers: ['ou_zhangsan', 'ou_lisi'],
    };
    await run('rm zhang@example.com');
    expect(store.settings.whitelist).toEqual(['ou_lisi']);
    expect(store.settings.pausedPeers).toEqual(['ou_lisi']);
  });

  it('on 时清掉已过期的定时自关闭，不新设就保留', async () => {
    const past = Math.floor(Date.now() / 1000) - 60;
    store.settings = { enabled: false, whitelist: ['ou_alice'], expiresAtSec: past };
    await run('on');
    expect(store.settings.expiresAtSec).toBe(0);
  });

  it('unsafe 默认拒绝，allow 默认 24 小时、forever 才无期限，deny 撤销', async () => {
    const before = await run('unsafe');
    expect(before.join('\n')).toContain('代答已停轮询');
    await run('unsafe allow');
    expect(store.settings.allowUnsandboxed).toBe(true);
    const until = store.settings.unsafeAllowUntilSec;
    expect(typeof until).toBe('number');
    // 24 小时 ± 1 分钟：到期后自动回拒绝，忘了关的窗口有界。
    expect(Math.abs((until as number) - Date.now() / 1000 - 24 * 3600)).toBeLessThan(60);
    const allowed = await run('unsafe');
    expect(allowed.join('\n')).toContain('已显式放行');
    store.settings.enabled = true;
    store.settings.whitelist = ['ou_alice'];
    const status = await run('status');
    expect(status.join('\n')).toContain('会话沙盒');
    expect(status.join('\n')).toContain('限时放行至');
    await run('unsafe allow forever');
    expect(store.settings.unsafeAllowUntilSec).toBe(0);
    await run('unsafe deny');
    expect(store.settings.allowUnsandboxed).toBe(false);
  });

  it('status 在禁答词为空时明确告警：0 条等于什么都没拦', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    const replies = await run('status');
    expect(replies.join('\n')).toContain('未生效');
    expect(replies.join('\n')).toContain('/inbox on');
  });

  it('status 在禁答词非空时只报数量', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'], denyTopics: ['转账'] };
    const replies = await run('status');
    expect(replies.join('\n')).toContain('禁答话题：1 条');
    expect(replies.join('\n')).not.toContain('未生效');
  });

  it('drop 丢掉草稿后列表里不再出现，编号回到 1 号', async () => {
    store.ledger = [drafted()];
    const replies = await run('drop 1');
    expect(replies.join('\n')).toContain('已丢弃第 1 条');
    const listed = await run('list');
    expect(listed.join('\n')).toContain('没有待发草稿');
  });

  it('同一人连续两次被丢自动转临时接管，第三次丢弃不再重复加', async () => {
    store.settings = { enabled: true, whitelist: ['ou_friend'], peerLabels: {} };
    store.ledger = [drafted({ messageId: 'om_2' })];
    await run('drop 1');
    expect(store.settings.pausedPeers).toBeUndefined();
    store.ledger = [drafted({ messageId: 'om_3' }), ...store.ledger];
    const second = await run('drop 1');
    expect(second.join('\n')).toContain('自动转为临时接管');
    expect(store.settings.pausedPeers).toEqual(['ou_friend']);
    store.ledger = [drafted({ messageId: 'om_4' }), ...store.ledger];
    const third = await run('drop 1');
    expect(store.settings.pausedPeers).toEqual(['ou_friend']);
    expect(third.join('\n')).toContain('已丢弃第 1 条');
  });

  it('禁答自动 declined 不算本人丢弃，不该触发接管', async () => {
    store.settings = { enabled: true, whitelist: ['ou_friend'] };
    store.ledger = [
      drafted({ messageId: 'om_d2' }),
      { ts: Date.now() - 1, sender: 'ou_friend', inbound: '工资多少', confirmed: false, result: 'declined', error: 'deny:工资' },
    ];
    const replies = await run('drop 1');
    expect(store.settings.pausedPeers).toBeUndefined();
    expect(replies.join('\n')).toContain('已丢弃第 1 条');
  });

  it('已发过的草稿不再列出来，也不占编号', async () => {
    store.ledger = [
      { ts: Date.now(), sender: 'ou_friend', inbound: '问一下', outbound: '明天', confirmed: true, result: 'sent', messageId: 'om_out', sourceMessageId: 'om_inbound' },
      drafted(),
      drafted({ messageId: 'om_newer', inbound: '另一件事' }),
    ];
    const listed = await run('list');
    expect(listed.join('\n')).not.toContain('这个接口几点能好');
    expect(listed.join('\n')).toContain('另一件事');
    expect(listed.join('\n')).not.toContain('2.');
  });

  it('send 拦下含凭证的正文，一条都不发', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    const replies = await run('send 1 sk-abcdefghijklmnopqrst');
    expect(owner.sends).toHaveLength(0);
    expect(store.ledger[0].result).toBe('drafted');
    expect(replies.join('\n')).toContain('已拦下');
  });

  it('send 在本人已经自己回过话之后作废，不重复表态', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    owner.draftCheck = { ok: false, reason: 'owner_replied', detail: '我已经回过了' };
    const replies = await run('send 1 下午三点前给你');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('已经自己回过话');
  });

  it('send 在对方那条私信已撤回时作废', async () => {
    store.settings = { enabled: true, whitelist: ['ou_alice'] };
    store.ledger = [drafted()];
    owner.draftCheck = { ok: false, reason: 'source_gone' };
    const replies = await run('send 1 下午三点前给你');
    expect(owner.sends).toHaveLength(0);
    expect(replies.join('\n')).toContain('已撤回');
  });

  it('未知子命令回完整用法，不静默什么都不做', async () => {
    const replies = await run('wat');
    expect(replies.join('\n')).toContain('用法：');
  });
});
