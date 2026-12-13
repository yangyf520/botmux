/**
 * 私信代答的通知卡：一份草稿生成时发到 owner 私聊，带「丢弃 / 静音此人 / 已知」 三键。
 *
 * 卡片上没有「发送」——代答要发出去的正文来自 carrier 会话里 CLI 的回复，台账只留
 * 同事原文，没有可发的正文；硬放一个「发送」按钮只能替本人发一句空话。真正要发的
 * 内容本人已经在会话里改好，走 `/inbox send <编号> <正文>`，卡片只管处理与静音。
 *
 * 按钮 value 只带入站消息 id（`om_`）。卡片存在客户端，任何状态都不该从卡片自 身取信：
 * 点下去时重新读台账、重新判断这份草稿还在不在待办里。
 */
import { dmIdempotencyDigest, dmManualDropStreak, formatDmPeer, openDmDrafts } from './dm-inbox-owner.js';
import { callbackButton, simpleCard } from './card-primitives.js';
import { escapeLarkMd } from './dash-card-common.js';
import { sendUserMessageReceipt } from './client.js';
import { logger } from '../../utils/logger.js';
import {
  appendDmAgentReplyLedger,
  readDmAgentReplyLedger,
  readDmAgentReplySettings,
  updateDmAgentReplySettings,
} from '../../services/dm-agent-reply-store.js';

/** 卡片回调的唯一 action 名；具体动作用 value.op 区分。 */
export const DM_DRAFT_CARD_ACTION = 'dm_draft_card';

export type DmDraftCardOp = 'drop' | 'pause' | 'ack';

const DRAFT_CARD_OPS: ReadonlySet<string> = new Set<DmDraftCardOp>(['drop', 'pause', 'ack']);

export function isDmDraftCardOp(value: unknown): value is DmDraftCardOp {
  return typeof value === 'string' && DRAFT_CARD_OPS.has(value);
}

/** 卡片当前要显示的状态；`pending` 才带按钮。 */
export type DmDraftCardState = 'pending' | 'dropped' | 'paused' | 'acked';

const STATE_LINE: Record<Exclude<DmDraftCardState, 'pending'>, string> = {
  dropped: '已丢弃这条草稿，不再提醒。',
  paused: '已临时接管这位同事：他的私信不再出草稿，本人自己回。',
  acked: '已知，不再提醒这条。',
};

export interface DmDraftCardInput {
  /** 同事的显示名（名单里记的邮箱，没有就 ou_）。 */
  senderLabel: string;
  /** 同事原文（已合并碎片）。 */
  inbound: string;
  /** 草稿生成时刻，给人看的时间。 */
  whenText: string;
  /** 入站消息 id，卡片回调凭它在台账里找回这份草稿。 */
  key: string;
  state?: DmDraftCardState;
}

const MAX_INBOUND_CHARS = 600;

export function buildDmDraftCard(input: DmDraftCardInput): string {
  const state = input.state ?? 'pending';
  // 同事原文整段进 markdown，必须按「不可信文本」处理：`escapeLarkMd` 挡不住
  // `[文字](链接)`，而链接渲染出来就是一个可点的外部地址。方括号换成全角，
  // 链接语法失效、原文照样读得懂。
  const quoted = escapeLarkMd(
    input.inbound.length > MAX_INBOUND_CHARS
      ? `${input.inbound.slice(0, MAX_INBOUND_CHARS)}…`
      : input.inbound,
  ).replace(/\[/g, '［').replace(/\]/g, '］');
  const body = [
    `**${escapeLarkMd(input.senderLabel)}** 发来私信（${input.whenText}）`,
    quoted,
  ].join('\n\n');
  const note = state === 'pending'
    ? '回复在下面这条会话里；只留一条草稿时 `/inbox send <编号>` 直接发它，想改就带上自己的正文。这张卡只管处理或静音。'
    : STATE_LINE[state];
  const buttons = state === 'pending'
    ? [
        callbackButton('丢弃', 'danger', { action: DM_DRAFT_CARD_ACTION, op: 'drop', key: input.key }),
        callbackButton('静音此人', 'default', { action: DM_DRAFT_CARD_ACTION, op: 'pause', key: input.key }),
        callbackButton('已知', 'default', { action: DM_DRAFT_CARD_ACTION, op: 'ack', key: input.key }),
      ]
    : undefined;
  return JSON.stringify(simpleCard({
    title: state === 'pending' ? '代答：有一条私信待处理' : '代答：已处理',
    template: state === 'pending' ? 'blue' : 'grey',
    markdown: body,
    div: note,
    ...(buttons ? { buttons } : {}),
  }));
}

/** 把草稿通知卡发到 owner 私聊。失败只记日志，不影响草稿本身落台账。 */
export async function sendDmDraftCard(
  larkAppId: string,
  ownerOpenId: string,
  input: DmDraftCardInput,
  /** `remind` 用于心跳提醒：同一份草稿的首卡与提醒卡必须用不同幂等键。 */
  purpose: 'card' | 'remind' = 'card',
): Promise<void> {
  await sendUserMessageReceipt(
    larkAppId,
    ownerOpenId,
    buildDmDraftCard(input),
    'interactive',
    draftCardIdempotencyKey(purpose, input.key),
  );
}

/** 飞书 uuid 上限 50 字。超长入站 id 换成短摘要，否则卡片会因参数非法而发不出去。 */
export function draftCardIdempotencyKey(purpose: 'card' | 'remind', key: string): string {
  const full = `dm-draft-${purpose}-${key}`;
  return full.length <= 50 ? full : `dm-draft-${purpose}-${dmIdempotencyDigest(key)}`;
}

export interface DmDraftActionOutcome {
  ok: boolean;
  /** `missing`：草稿已不待办（发过 / 丢过 / 撤回）；`write_failed`：台账写盘失败。 */
  reason?: 'missing' | 'write_failed';
  sender?: string;
  /** 卡片要回写的字段：动作成功后把同一张卡改成「已处理」，不再留按钮。 */
  senderLabel?: string;
  inbound?: string;
  draftTs?: number;
  /** 这次动作是否把这位同事转成了临时接管。 */
  pausedPeer?: boolean;
}

function settleDraft(
  draft: { sender: string; inbound: string; messageId?: string },
  op: DmDraftCardOp,
): boolean {
  return appendDmAgentReplyLedger({
    ts: Date.now(),
    sender: draft.sender,
    inbound: draft.inbound,
    confirmed: op !== 'ack',
    // `reminded` 是提醒记录，不是处理结果：列表与心跳都靠它区分「还没看」与「已看过」。
    result: op === 'ack' ? 'reminded' : 'declined',
    ...(draft.messageId ? { sourceMessageId: draft.messageId } : {}),
    ...(op === 'drop' ? { error: 'owner_dropped' } : {}),
  });
}

/**
 * 卡片三键的共同实现：`/inbox drop` 走同一条路径，避免命令与卡片各写一份状态机。
 * `drop` 与 `/inbox drop` 等价（含连续被弃转接管）；`pause` 只做临时接管；
 * `ack` 只压掉这条的后续提醒。
 */
export function applyDmDraftCardOp(key: string, op: DmDraftCardOp): DmDraftActionOutcome {
  const ledger = readDmAgentReplyLedger();
  const draft = openDmDrafts(ledger).find(entry => entry.messageId === key);
  if (!draft || !draft.messageId) return { ok: false, reason: 'missing' };
  const settings = readDmAgentReplySettings();
  const senderLabel = formatDmPeer(draft.sender, settings.peerLabels);
  const paused = new Set(settings.pausedPeers ?? []);
  // 「静音此人」的全部效果就是这条配置：先写它、写成功才收口草稿。反过来先落结论再写
  // 配置的话，配置写失败就成了「草稿显示已处理，人却没被静音」——两处状态各说各话。
  if (op === 'pause' && !paused.has(draft.sender)) {
    paused.add(draft.sender);
    if (!updateDmAgentReplySettings({ pausedPeers: [...paused] })) {
      return { ok: false, reason: 'write_failed', sender: draft.sender };
    }
  }
  if (!settleDraft({ sender: draft.sender, inbound: draft.inbound, messageId: draft.messageId }, op)) {
    return { ok: false, reason: 'write_failed', sender: draft.sender };
  }
  let pausedPeer = op === 'pause';
  if (op === 'drop') {
    // 连败自动接管只是附赠：配置写不进去不该回滚已经丢掉的草稿，但也不能谎称接管成功。
    if (dmManualDropStreak(readDmAgentReplyLedger(), draft.sender) >= 2
      && !paused.has(draft.sender)) {
      paused.add(draft.sender);
      pausedPeer = updateDmAgentReplySettings({ pausedPeers: [...paused] });
      if (!pausedPeer) logger.warn(`[dm-draft-card] 连续被弃转临时接管未写盘：sender=${draft.sender}`);
    } else if (paused.has(draft.sender)) {
      pausedPeer = true;
    }
  }
  return { ok: true, sender: draft.sender, senderLabel, inbound: draft.inbound, draftTs: draft.ts, pausedPeer };
}
