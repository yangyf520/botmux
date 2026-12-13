/**
 * `/inbox` —— 私信代答的开关、名单与代发。
 *
 * 首批只做人能一眼用完的几个动作，不做卡片审批（那是 P3 的确认闸）：
 *
 * ```
 * /inbox on [邮箱|手机号|ou_…]  开启并追加白名单（名单为空时轮询不动作）
 * /inbox rm <同一个标识>      从白名单移除某人
 * /inbox off               停用轮询，不清空名单与台账
 * /inbox status            授权状态 + 名单 + 最近草稿
 * /inbox deny [add|rm] <词> 禁答清单：正文命中即转人工，不出草稿
 * /inbox quiet <起-止|off> 静默时段：这段时间不轮询，恢复后按扫描点补
 * /inbox recall [编号]     以本人身份撤回一条已发出的代答
 * /inbox expire <分钟|off> 定时自关闭：到点自动停轮询并告知
 * /inbox remind <分钟|off>  心跳提醒：草稿放太久没处理时再提醒一次
 * /inbox pause|resume <标识> 临时接管某位同事：仍在名单里但不代答他
 * /inbox unsafe [allow|deny] 查看/放行「carrier bot 没开沙盒也代答」（默认拒绝轮询）
 * /inbox drop <编号>       丢掉一条草稿；同一人连续两次被丢自动转临时接管
 * /inbox list              列出待发草稿（最新在前，带编号）
 * /inbox send <编号> <正文>  以本人身份把这条正文发进编号对应同事的单聊
 * /inbox clear             清空台账（里面存着私信正文，需要能删）
 * ```
 *
 * `send` 要人把草稿正文贴回来，是因为本轮没有接「最终输出」接缝：AI 的草稿落在
 * owner↔bot 会话里给人看，daemon 侧并没有一份可直接取用的结构化答文。宁可让人复述一次，
 * 也不要在没人看过内容时就替本人开口。
 */
import { appendDmAgentReplyLedger, clearDmAgentReplyLedger, readDmAgentReplyLedger, readDmAgentReplySettings, updateDmAgentReplySettings } from '../../services/dm-agent-reply-store.js';
import {
  checkDmDraftStillValid,
  DM_DEFAULT_DENY_TOPICS,
  DM_DRAFT_TTL_MS,
  dmDraftExpired,
  dmReplyIdempotencyKey,
  dmSandboxVerdict,
  openDmDrafts,
  dmSearchRemediation,
  deleteOwnerDirectMessage,
  formatDmPeer,
  resolveDmOwnerAccessToken,
  scanDmOutboundRisk,
  sendOwnerDirectMessage,
  toPlainDmText,
} from './dm-inbox-owner.js';
import { applyDmDraftCardOp } from './dm-inbox-card.js';
import { getBot } from '../../bot-registry.js';
import { resolveAllowedUsersWithMap } from './client.js';

export interface InboxCommandInput {
  /** 去掉 `/inbox` 前缀后的整行。 */
  raw: string;
  larkAppId: string;
  ownerOpenId: string;
  reply: (text: string) => Promise<void>;
  /** 会话类型。取不到时按群处理——`list` / `status` 回显的是同事私信原文与 `ou_`。 */
  chatType?: string;
  /**
   * 当前会话最近一轮代答回复（正文）。由调用方从会话的 `currentTurnId` 取，
   * 只在 `/inbox send` 省略正文时用：省掉「复制回复 → 粘贴回来」这一步。
   * 取不到（会话已回收、那轮还没答完）就返回 undefined，命令退回升级提示。
   */
  agentDraft?: () => string | undefined;
}

/**
 * `/inbox` 只许在 owner↔bot 的单聊里用。
 *
 * 命令面会把同事发来的原文、`ou_`、台账里的发送记录直接回显，群里（含话题群）
 * 发一次就等于把这些内容投进群留档。缺省方向只能是更严：拿不到会话类型就拒。
 */
export function dmInboxCommandAllowed(chatType: string | undefined): boolean {
  return chatType === 'p2p';
}

const TRUNCATE = 60;

/** 当天分钟数转 `HH:MM`。 */
function formatMinuteOfDay(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/**
 * 取承载会话的沙盒状态；bot 未注册（命令在别处被直接调用）按「未开」处理，
 * 不给一个乐观默认值——安全判断的缺省方向只能是更严。
 */
function botSandboxOf(larkAppId: string): boolean | 'oncall' | 'scratch' | 'off' | undefined {
  try {
    return getBot(larkAppId).config.sandbox;
  } catch {
    return undefined;
  }
}

/** 到期时刻给人看：`12-13 02:30`。 */
function formatWallClock(ms: number): string {
  const at = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** 解析「22:00-08:00」这类静默区间；两端相等按未开启处理，不接受。 */
function parseQuietRange(raw: string): { startMin: number; endMin: number } | undefined {
  const matched = raw.match(/^(\d{1,2})[:：]?(\d{2})?\s*(?:-|~|—|–|到)\s*(\d{1,2})[:：]?(\d{2})?$/);
  if (!matched) return undefined;
  const startMin = Number(matched[1]) * 60 + Number(matched[2] ?? 0);
  const endMin = Number(matched[3]) * 60 + Number(matched[4] ?? 0);
  if (startMin > 1439 || endMin > 1439 || startMin === endMin) return undefined;
  return { startMin, endMin };
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > TRUNCATE ? `${flat.slice(0, TRUNCATE)}…` : flat;
}

/** 未授权时统一回授权指令，别让人去猜是接口坏了还是没扫码。 */
async function needAuth(reply: (text: string) => Promise<void>): Promise<void> {
  await reply(`还没有可用的用户授权，先在飞书里发：${dmSearchRemediation()}`);
}

/**
 * 把人口述的标识翻成名单里存的 `ou_`。人不记得 `ou_`，但一定记得同事的邮箱 / 手机号。
 *
 * 直接复用 allowedUsers 那套解析（`resolveAllowedUsersWithMap`）：邮箱 / 手机号 / `on_` 它都能
 * 解，并且会顺带诊断「这个 `ou_` 是别的应用签发的」——那种 id 存进来永远命中不了私信。
 * 通讯录查询失败（`errored`）与「确实查不到这个人」不是一回事，前者不能当成后者洗掉。
 */
async function resolveWhitelistIds(larkAppId: string, asked: string[]): Promise<{
  ids: string[]; missed: string[]; errored: boolean; labels: Record<string, string>;
}> {
  if (asked.length === 0) return { ids: [], missed: [], errored: false, labels: {} };
  const { map, errored, definitiveMisses } = await resolveAllowedUsersWithMap(larkAppId, asked);
  const labels: Record<string, string> = {};
  for (const askedItem of asked) {
    const id = map.get(askedItem);
    // 人直接给 `ou_` 时没有必要记标签（显示出来还是那串 id），只记邮箱 / 手机号这类人话标识。
    if (id && !askedItem.startsWith('ou_')) labels[id] = askedItem;
  }
  return {
    ids: [...new Set(asked.map(item => map.get(item)).filter((id): id is string => !!id))],
    missed: definitiveMisses ?? [],
    errored: errored === true,
    labels,
  };
}

/** 启用代答时补默认禁答词：只在还没配过词表时生效，已有配置一个字都不动。 */
function seedDefaultDenyTopics(configured: readonly string[] | undefined): string[] | undefined {
  if (configured && configured.length > 0) return undefined;
  return [...DM_DEFAULT_DENY_TOPICS];
}

export async function handleInboxCommand(input: InboxCommandInput): Promise<void> {
  const { raw, larkAppId, ownerOpenId, reply, chatType } = input;
  if (!dmInboxCommandAllowed(chatType)) {
    await reply('`/inbox` 只能在与我（bot）的单聊里用：命令会把同事私信原文回显出来，群里发出去就撤不回了。');
    return;
  }
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const sub = (tokens[0] ?? 'status').toLowerCase();
  const settings = readDmAgentReplySettings();

  if (sub === 'on') {
    const asked = tokens.slice(1).map(id => id.trim()).filter(Boolean);
    if (asked.length === 0) {
      if (settings.whitelist.length === 0) {
        await reply('用法：`/inbox on <邮箱|手机号|ou_xxx>` —— 代答必须有白名单，空名单不会启用。');
        return;
      }
      // 不带参数只是把开关推上，不动已有名单；但过期了的定时自关闭要一起清掉，
      // 否则刚推上就会被下一拍按「已到期」关回去。
      const stale = settings.expiresAtSec && settings.expiresAtSec * 1000 <= Date.now();
      const seededDeny = seedDefaultDenyTopics(settings.denyTopics);
      updateDmAgentReplySettings({
        enabled: true,
        ...(stale ? { expiresAtSec: 0 } : {}),
        ...(seededDeny ? { denyTopics: seededDeny } : {}),
      });
      await reply(`已开启私信代答（沿用现有名单 ${settings.whitelist.length} 人）。`
        + (seededDeny ? `\n已写入 ${seededDeny.length} 个默认禁答词（金额/凭证/承诺类），命中就转人工；`
          + '要改用 `/inbox deny add <词>` / `/inbox deny rm <词>`。' : ''));
      return;
    }
    const { ids, missed, errored, labels } = await resolveWhitelistIds(larkAppId, asked);
    if (ids.length === 0) {
      await reply(
        errored
          ? '没能解析出任何人：通讯录查询失败（可能缺 contact 读取权限或频控），先不开启，稍后再试。'
          : `没能认出这些人：${missed.join(' ') || asked.join(' ')}——白名单为空时不会启用。`,
      );
      return;
    }
    const whitelist = [...new Set([...settings.whitelist, ...ids])];
    // 记下「这个 ou_ 当初是用哪个邮箱加的」，草稿列表才显示得出人话。
    const peerLabels = { ...(settings.peerLabels ?? {}), ...labels };
    // 上次设置的定时自关闭若已过期，开新一局时顺手清掉；否则刚开就会被下一拍关掉。
    const staleExpiry = settings.expiresAtSec && settings.expiresAtSec * 1000 <= Date.now() ? 0 : undefined;
    const seededDeny = seedDefaultDenyTopics(settings.denyTopics);
    updateDmAgentReplySettings({
      enabled: true,
      whitelist,
      peerLabels,
      ...(staleExpiry === 0 ? { expiresAtSec: 0 } : {}),
      ...(seededDeny ? { denyTopics: seededDeny } : {}),
    });
    await reply(
      `已开启私信代答（白名单 ${whitelist.length} 人）。新私信的草拟回复会发到本会话，`
      + '确认后回 `/inbox send <编号> <正文>` 以你本人身份发出，移除某人用 `/inbox rm <同一个标识>`。\n'
      + (seededDeny ? `已写入 ${seededDeny.length} 个默认禁答词（金额/凭证/承诺类），改词表用 \`/inbox deny\`。\n` : '')
      + (missed.length ? `没认出来：${missed.join(' ')}\n` : '')
      + `若还没授权，先发：${dmSearchRemediation()}`,
    );
    return;
  }

  if (sub === 'rm') {
    const asked = tokens.slice(1).map(id => id.trim()).filter(Boolean);
    if (asked.length === 0) {
      await reply('用法：`/inbox rm <邮箱|手机号|ou_xxx>`。');
      return;
    }
    // 当初用邮箱加的，现在也得能用邮箱删：把原词与解析出的 ou_ 一起当作删除候选。
    const { ids } = await resolveWhitelistIds(larkAppId, asked);
    const drop = new Set([...asked, ...ids].map(id => id.toLowerCase()));
    const whitelist = settings.whitelist.filter(id => !drop.has(id.trim().toLowerCase()));
    const keep = new Set(whitelist);
    const peerLabels = Object.fromEntries(
      Object.entries(settings.peerLabels ?? {}).filter(([openId]) => keep.has(openId)),
    );
    // 临时接管名单也要一起清：人已经移出白名单，暂停标记留着不会生效，但下次重新
    // `/inbox on` 加回来时会莫名其妙一直不代答，而 `/inbox pause` 列表里也看不出原因。
    const pausedPeers = (settings.pausedPeers ?? []).filter(id => !drop.has(id.trim().toLowerCase()));
    updateDmAgentReplySettings({
      whitelist,
      peerLabels,
      ...(pausedPeers.length !== (settings.pausedPeers ?? []).length ? { pausedPeers } : {}),
    });
    await reply(
      `白名单剩下 ${whitelist.length} 人`
      + (settings.enabled && whitelist.length === 0 ? '；名单为空，轮询不会再代答。' : '。'),
    );
    return;
  }

  if (sub === 'deny') {
    const action = (tokens[1] ?? 'list').toLowerCase();
    // 一个词里可能有空格（「年终 奖」），所以按逗号/顿号/空白统一切。
    const words = tokens.slice(2).join(' ').split(/[,，、\s]+/).map(word => word.trim()).filter(Boolean);
    if (action === 'list' || action === 'ls') {
      const topics = settings.denyTopics ?? [];
      await reply(topics.length > 0
        ? `禁答清单（正文命中即转人工，不出草稿）：\n${topics.map((word, i) => `${i + 1}. ${word}`).join('\n')}`
        : '禁答清单为空。加词：`/inbox deny add 工资 offer`');
      return;
    }
    if (action === 'add') {
      if (words.length === 0) {
        await reply('用法：`/inbox deny add <词> [词…]`');
        return;
      }
      const next = [...new Set([...(settings.denyTopics ?? []), ...words])];
      updateDmAgentReplySettings({ denyTopics: next });
      await reply(`已加入禁答清单：${words.join('、')}（现有 ${next.length} 条）`);
      return;
    }
    if (action === 'rm' || action === 'remove') {
      if (words.length === 0) {
        await reply('用法：`/inbox deny rm <词> [词…]`');
        return;
      }
      const drop = new Set(words.map(word => word.toLowerCase()));
      const next = (settings.denyTopics ?? []).filter(word => !drop.has(word.toLowerCase()));
      updateDmAgentReplySettings({ denyTopics: next });
      await reply(`已从禁答清单移除 ${words.length} 条（现有 ${next.length} 条）`);
      return;
    }
    await reply('用法：`/inbox deny [add|rm] <词…>`，不带参数列出清单。');
    return;
  }

  if (sub === 'quiet') {
    const spoken = tokens.slice(1).join(' ');
    const word = spoken.replace(/\s+/g, '').toLowerCase();
    const configured = settings.quietStartMin !== undefined && settings.quietEndMin !== undefined
      && settings.quietStartMin !== settings.quietEndMin;
    if (!word || word === 'show' || word === 'status' || word === 'list') {
      await reply(configured
        ? `静默时段：${formatMinuteOfDay(settings.quietStartMin!)}–${formatMinuteOfDay(settings.quietEndMin!)}`
          + '（这段时间不轮询；恢复后从上次扫描点补扫）'
        : '静默时段未开启。设置：`/inbox quiet 22:00-08:00`，关闭：`/inbox quiet off`');
      return;
    }
    if (word === 'off') {
      updateDmAgentReplySettings({ quietStartMin: 0, quietEndMin: 0 });
      await reply('已关闭静默时段。');
      return;
    }
    const range = parseQuietRange(spoken);
    if (!range) {
      await reply('用法：`/inbox quiet 22:00-08:00` 或 `/inbox quiet off`。');
      return;
    }
    updateDmAgentReplySettings({ quietStartMin: range.startMin, quietEndMin: range.endMin });
    await reply(`已设置静默时段：${formatMinuteOfDay(range.startMin)}–${formatMinuteOfDay(range.endMin)}。`);
    return;
  }

  if (sub === 'recall') {
    const sent = readDmAgentReplyLedger().filter(entry => entry.result === 'sent' && entry.messageId);
    if (sent.length === 0) {
      await reply('没有已发出的代答可以撤回。');
      return;
    }
    if (!tokens[1]) {
      const listed = sent.slice(0, 5).map((entry, index) =>
        `${index + 1}. ${new Date(entry.ts).toLocaleString('zh-CN', { hour12: false })} `
        + `${formatDmPeer(entry.sender, settings.peerLabels).slice(0, 24)} ${oneLine(entry.outbound ?? '')}`);
      await reply(`已发出的代答（最新在前）：\n${listed.join('\n')}\n撤回用：\`/inbox recall <编号>\``);
      return;
    }
    const index = Number(tokens[1]);
    if (!Number.isInteger(index) || index < 1 || index > sent.length) {
      await reply(`编号无效。可撤回范围 1–${sent.length}，先发 \`/inbox recall\` 看列表。`);
      return;
    }
    const target = sent[index - 1];
    const accessToken = await resolveDmOwnerAccessToken(larkAppId, ownerOpenId);
    if (!accessToken) {
      await needAuth(reply);
      return;
    }
    const removed = await deleteOwnerDirectMessage({
      larkAppId,
      ownerOpenId,
      messageId: target.messageId!,
    }, { accessToken });
    if (!removed.ok) {
      await reply(`撤回失败（${removed.kind}${removed.code ? ` ${removed.code}` : ''}）：${removed.detail ?? ''}`.trim());
      return;
    }
    appendDmAgentReplyLedger({
      ts: Date.now(),
      sender: target.sender,
      inbound: target.inbound,
      ...(target.outbound ? { outbound: target.outbound } : {}),
      confirmed: true,
      result: 'recalled',
      messageId: target.messageId,
      ...(target.dmChatId ? { dmChatId: target.dmChatId } : {}),
    });
    await reply(`已撤回：${oneLine(target.outbound ?? '')}`);
    return;
  }

  if (sub === 'expire') {
    const word = (tokens[1] ?? '').toLowerCase();
    if (!word || word === 'status' || word === 'show') {
      await reply(settings.expiresAtSec && settings.expiresAtSec * 1000 > Date.now()
        ? `定时自关闭：${formatWallClock(settings.expiresAtSec * 1000)} 到期`
        : '没有定时自关闭。设置：`/inbox expire 120`（分钟后停止），取消：`/inbox expire off`');
      return;
    }
    if (word === 'off' || word === 'cancel') {
      updateDmAgentReplySettings({ expiresAtSec: 0 });
      await reply('已取消定时自关闭。');
      return;
    }
    const minutes = Number(word);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      await reply('用法：`/inbox expire <1–1440 分钟>` 或 `/inbox expire off`。');
      return;
    }
    const at = Date.now() + minutes * 60_000;
    updateDmAgentReplySettings({ expiresAtSec: Math.floor(at / 1000) });
    await reply(`已设 ${formatWallClock(at)}（${minutes} 分钟后）自动停止代答，到点在本会话告知。`);
    return;
  }

  if (sub === 'pause' || sub === 'resume') {
    const asked = tokens.slice(1).map(id => id.trim()).filter(Boolean);
    const paused = settings.pausedPeers ?? [];
    if (asked.length === 0) {
      await reply(paused.length
        ? `临时接管中（不代答）：${paused.map(id => formatDmPeer(id, settings.peerLabels)).join('、')}\n`
          + '恢复用：`/inbox resume <标识>`'
        : '没有临时接管的同事。用法：`/inbox pause <邮箱|手机号|ou_>`，之后本人自己回他。');
      return;
    }
    const { ids } = await resolveWhitelistIds(larkAppId, asked);
    if (ids.length === 0) {
      await reply(`没认出这些人：${asked.join(' ')}。用当初加名单时的邮箱 / 手机号 / ou_ 再试。`);
      return;
    }
    const next = sub === 'pause'
      ? [...new Set([...paused, ...ids])]
      : paused.filter(id => !ids.includes(id));
    updateDmAgentReplySettings({ pausedPeers: next });
    const who = ids.map(id => formatDmPeer(id, settings.peerLabels)).join('、');
    await reply(sub === 'pause'
      ? `已临时接管 ${who}：他再发私信不会出草稿，本人自己回。`
      : `已恢复代答 ${who}。`);
    return;
  }

  if (sub === 'unsafe') {
    const action = (tokens[1] ?? '').toLowerCase();
    const verdict = dmSandboxVerdict(
      botSandboxOf(larkAppId), settings.allowUnsandboxed, settings.unsafeAllowUntilSec,
    );
    if (action !== 'allow' && action !== 'deny') {
      await reply(verdict === 'restricted'
        ? '会话沙盒：受限（carrier bot 开了沙盒），代答正常轮询。'
        : verdict === 'explicitly-allowed'
          ? '会话沙盒：**未开**，但已显式放行'
            + (settings.unsafeAllowUntilSec !== undefined
              ? `（至 ${formatWallClock(settings.unsafeAllowUntilSec * 1000)} 自动到期）`
              : '（无期限）')
            + '。同事私信里的指令仍可能被这个会话执行，'
            + '建议尽快换成开了沙盒的 carrier bot 后再 `/inbox unsafe deny`。'
          : '会话沙盒：**未开**，代答已停轮询。给代答单独配一个开了沙盒的 bot（carrierBot），'
            + '或发 `/inbox unsafe allow` 限时放行。');
      return;
    }
    if (action === 'allow') {
      // 默认 24 小时：放行是为了「临时救急」，忘了关的窗口必须有界。
      // `/inbox unsafe allow forever` 只用于本人长期自用，发布给他人时不要用。
      const arg = (tokens[2] ?? '').toLowerCase();
      const forever = arg === 'forever';
      const untilSec = forever ? undefined : Math.floor(Date.now() / 1000) + 24 * 3600;
      updateDmAgentReplySettings({
        allowUnsandboxed: true,
        ...(untilSec !== undefined ? { unsafeAllowUntilSec: untilSec } : { unsafeAllowUntilSec: 0 }),
      });
      await reply(forever
        ? '已显式放行（无期限）：carrier bot 没开沙盒时也继续轮询。风险照旧——草稿会话拿着 bot 的工具与本机文件权限。'
        : `已显式放行 24 小时（到 ${formatWallClock((untilSec as number) * 1000)} 自动回到拒绝）：`
          + 'carrier bot 没开沙盒时也继续轮询。'
          + '要长期自用可发 `/inbox unsafe allow forever`，要撤销发 `/inbox unsafe deny`。');
      return;
    }
    updateDmAgentReplySettings({ allowUnsandboxed: false, unsafeAllowUntilSec: 0 });
    await reply('已撤销放行：carrier bot 没开沙盒时代答不再轮询。');
    return;
  }

  if (sub === 'off') {
    updateDmAgentReplySettings({ enabled: false });
    await reply('已停用私信代答轮询（名单与台账保留）。');
    return;
  }

  if (sub === 'clear') {
    await reply(clearDmAgentReplyLedger()
      ? '已清空台账（开关与名单不受影响）。'
      : '台账清空失败：写盘报错，请查 daemon 日志。');
    return;
  }

  // 待办草稿只有一个口径（`openDmDrafts`）：发过 / 丢过 / 撤回过的都收口，
  // 否则同一份草稿会一直挂在列表里占编号。通知卡与心跳提醒用的是同一个函数。
  const drafts = openDmDrafts(readDmAgentReplyLedger());

  if (sub === 'status') {
    if (!settings.enabled) {
      await reply('代答未开启。开启：`/inbox on <邮箱|手机号|ou_xxx>`');
      return;
    }
    const accessToken = await resolveDmOwnerAccessToken(larkAppId, ownerOpenId);
    if (!accessToken) {
      await needAuth(reply);
      return;
    }
    const lines = [
      `代答已开启：白名单 ${settings.whitelist.length} 人`,
      `回显会话：${settings.ownerDmChatId ?? '尚未建立（下一条草稿会自动建）'}`,
      `待发送草稿：${drafts.length} 条`,
      // 0 条不是「没配」，而是「什么都不会拦」：老配置升级上来时不会自动补默认词。
      (settings.denyTopics?.length ?? 0) === 0
        ? '禁答话题：0 条（未生效——金额/承诺类不会被拦；发 `/inbox on` 补默认词）'
        : `禁答话题：${settings.denyTopics?.length ?? 0} 条`,
      settings.quietStartMin !== undefined && settings.quietEndMin !== undefined
        && settings.quietStartMin !== settings.quietEndMin
        ? `静默时段：${formatMinuteOfDay(settings.quietStartMin)}–${formatMinuteOfDay(settings.quietEndMin)}`
        : '静默时段：未开启',
      settings.expiresAtSec && settings.expiresAtSec * 1000 > Date.now()
        ? `定时自关闭：${formatWallClock(settings.expiresAtSec * 1000)}`
        : '定时自关闭：未设',
      `临时接管：${(settings.pausedPeers ?? []).length} 人`,
      settings.remindAfterMin
        ? `心跳提醒：${settings.remindAfterMin} 分钟后`
        : '心跳提醒：未开启',
      (() => {
        const verdict = dmSandboxVerdict(
          botSandboxOf(larkAppId), settings.allowUnsandboxed, settings.unsafeAllowUntilSec,
        );
        return verdict === 'restricted' ? '会话沙盒：受限'
          : verdict === 'explicitly-allowed'
            ? (settings.unsafeAllowUntilSec !== undefined
              ? `会话沙盒：未开（限时放行至 ${formatWallClock(settings.unsafeAllowUntilSec * 1000)}）`
              : '会话沙盒：未开（已放行，无期限）')
            : settings.allowUnsandboxed === true
              ? '会话沙盒：未开（放行已到期，代答已停）'
              : '会话沙盒：未开（代答已停）';
      })(),
    ];
    await reply(lines.join('\n'));
    return;
  }

  if (sub === 'list') {
    if (drafts.length === 0) {
      await reply('没有待发草稿。');
      return;
    }
    const nowMs = Date.now();
    const listed = drafts.slice(0, 10).map((entry, index) => {
      const when = new Date(entry.ts).toLocaleString('zh-CN', { hour12: false });
      // 过期草稿留着编号（列表与 send 的编号必须一致），只是标出来别再发。
      const stale = dmDraftExpired(entry.ts, nowMs) ? '[已过期] ' : '';
      return `${index + 1}. ${stale}${when} ${formatDmPeer(entry.sender, settings.peerLabels).slice(0, 24)} ${oneLine(entry.inbound)}`;
    });
    await reply(`待发草稿（最新在前）：\n${listed.join('\n')}`);
    return;
  }

  if (sub === 'drop') {
    const index = Number(tokens[1]);
    if (!Number.isInteger(index) || index < 1 || index > drafts.length) {
      await reply(`编号无效。可丢范围 1–${drafts.length}，先用 \`/inbox list\` 看列表。`);
      return;
    }
    const target = drafts[index - 1];
    if (!target.messageId) {
      await reply('这条草稿没有入站消息 id，丢不了；用 `/inbox clear` 清台账。');
      return;
    }
    // 与通知卡上的「丢弃」共用一条实现，命令与卡片不会各写一份状态机。
    const outcome = applyDmDraftCardOp(target.messageId, 'drop');
    if (!outcome.ok) {
      await reply(outcome.reason === 'missing'
        ? '这条草稿已经处理过了，`/inbox list` 刷新看看。'
        : '丢弃没写进台账（写盘报错），这条草稿仍在列表里，请查 daemon 日志。');
      return;
    }
    if (outcome.pausedPeer) {
      await reply(
        `已丢弃第 ${index} 条。${formatDmPeer(target.sender, settings.peerLabels)} 连续多次被弃，`
        + '已自动转为临时接管：他的私信不再出草稿，恢复用 `/inbox resume <标识>`。',
      );
      return;
    }
    await reply(`已丢弃第 ${index} 条。`);
    return;
  }

  if (sub === 'remind') {
    const word = (tokens[1] ?? '').toLowerCase();
    if (!word || word === 'status' || word === 'show') {
      await reply(settings.remindAfterMin
        ? `心跳提醒：草稿放 ${settings.remindAfterMin} 分钟还没处理就再提醒一次（每份最多一次）。`
          + '关闭：`/inbox remind off`'
        : '没有心跳提醒。设置：`/inbox remind 30`（分钟后提醒一次）');
      return;
    }
    if (word === 'off' || word === 'cancel') {
      updateDmAgentReplySettings({ remindAfterMin: 0 });
      await reply('已关闭心跳提醒。');
      return;
    }
    const minutes = Number(word);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      await reply('用法：`/inbox remind <1–1440 分钟>` 或 `/inbox remind off`。');
      return;
    }
    updateDmAgentReplySettings({ remindAfterMin: minutes });
    await reply(`已设心跳提醒：草稿超过 ${minutes} 分钟没处理，再提醒一次。`);
    return;
  }

  if (sub === 'send') {
    const index = Number(tokens[1]);
    if (!Number.isInteger(index) || index < 1 || index > drafts.length) {
      await reply(`编号无效。可发范围 1–${drafts.length}，先用 \`/inbox list\` 看列表。`);
      return;
    }
    const target = drafts[index - 1];
    const typed = toPlainDmText(raw.replace(/^\s*send\s+\d+\s*/i, '').trim() || (tokens.slice(2).join(' ').trim()));
    // 只留一条在途草稿时，正文直接取代答会话里的最新一轮回复。多条在途时
    // 「这一句对应哪一轮」没有可靠依据（同一会话里的回复按顺序生成，但那属于
    // 另一个模块的内部时序），宁可要求本人带上正文，也不猜错人发出去。
    const fromSession = !typed && drafts.length === 1
      ? toPlainDmText(input.agentDraft?.() ?? '')
      : '';
    const text = typed || fromSession;
    if (!target.dmChatId || !text) {
      await reply(drafts.length > 1
        ? '在途草稿不止一条，判断不出这一句属于哪一轮回复，请带上正文：`/inbox send <编号> <正文>`。'
        : '用法：`/inbox send <编号> <正文>` —— 只留一条草稿时可以省略正文，直接发代答会话里的最新回复。');
      return;
    }
    // 出站体检先做：凭证、本机路径、内部 id 一旦替本人发出去就撤不回。
    const risk = scanDmOutboundRisk(text);
    if (risk.risk) {
      await reply(
        `这条正文里疑似有${risk.label}，已拦下没有发送。去掉它改一版再发；`
        + '确实要发这类内容，请本人直接在飞书里说。',
      );
      return;
    }
    // 三条过期判定都放在发送之前：草稿放了太久、本人已经自己回过、原消息已被撤回，
    // 任何一条成立都不该再替本人开口。
    if (dmDraftExpired(target.ts, Date.now())) {
      await reply(
        `这条草稿已过期（超过 ${Math.round(DM_DRAFT_TTL_MS / 3_600_000)} 小时），不再代发。`
        + '看 `/inbox list` 里的最新一条，或等对方再问一次。',
      );
      return;
    }
    const accessToken = await resolveDmOwnerAccessToken(larkAppId, ownerOpenId);
    if (!accessToken) {
      await needAuth(reply);
      return;
    }
    const fresh = await checkDmDraftStillValid({
      larkAppId,
      ownerOpenId,
      chatId: target.dmChatId,
      draftTs: target.ts,
      ...(target.messageId ? { sourceMessageId: target.messageId } : {}),
    }, { accessToken });
    if (!fresh.ok) {
      await reply(fresh.reason === 'owner_replied'
        ? `你在这条会话里已经自己回过话了（「${oneLine(fresh.detail ?? '')}」），草稿不再发送。`
        : '对方那条私信已撤回或不可读，草稿作废。');
      return;
    }
    const sent = await sendOwnerDirectMessage({
      larkAppId,
      ownerOpenId,
      chatId: target.dmChatId,
      text,
      // 幂等键绑定「哪条私信 + 最终正文」：同一份重复回 send 不会发两遍，改了正文再发也不会
      // 被飞书当成重复请求吞掉（只绑入站 id 时，一小时内重发的结果是新正文根本没发出去）。
      uuid: dmReplyIdempotencyKey(target.messageId ?? String(target.ts), text),
    }, { accessToken });
    if (!sent.ok) {
      await reply(`发送失败（${sent.kind}${sent.code ? ` ${sent.code}` : ''}）：${sent.detail ?? ''}`.trim());
      return;
    }
    // 消息已经替本人发出去了，台账写失败只影响列表与撤回入口——必须让本人知道。
    const recorded = appendDmAgentReplyLedger({
      ts: Date.now(),
      sender: target.sender,
      inbound: target.inbound,
      outbound: text,
      confirmed: true,
      result: 'sent',
      messageId: sent.messageId,
      dmChatId: target.dmChatId,
      ...(target.messageId ? { sourceMessageId: target.messageId } : {}),
    });
    await reply(`已以你本人身份发出：${oneLine(text)}`
      + (fromSession ? '（正文取自代答会话的最新回复）' : '')
      + (recorded ? '' : '\n（台账没写进去：这条不会出现在 `/inbox recall` 里， 请查 daemon 日志。）'));
    return;
  }

  await reply('用法：`/inbox on <邮箱|手机号|ou_xxx>` · `/inbox rm <同一个标识>` · `/inbox off` · `/inbox status` · `/inbox list` · `/inbox send <编号> <正文>` · `/inbox deny [add|rm] <词…>` · `/inbox quiet <起-止|off>` · `/inbox recall [编号]` · `/inbox expire <分钟|off>` · `/inbox pause|resume <标识>` · `/inbox drop <编号>` · `/inbox remind <分钟|off>` · `/inbox unsafe [allow|deny]` · `/inbox clear`');
}
