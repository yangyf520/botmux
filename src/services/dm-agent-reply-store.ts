import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { readJsonFileSoft } from '../utils/json-file.js';

/**
 * 「私信代答」的配置与台账。
 *
 * 配置是 owner 全局的一份（不是按 Bot）：登录态属于 owner 本人，在他名下任意一个 Bot
 * 里改开关，生效范围都是他自己那条私信通道。
 * 形态沿用仓库既有设置存储：`config.session.dataDir` 下 JSON 文件 + 跨进程锁 + 原子写。
 */

/**
 * 台账结果。
 * - `drafted`：已生成草稿并回显给 owner，**尚未对外发送**（轮询阶段的正常态）。
 * - `sent`：已以本人身份发给同事（`/inbox send` 之后）。
 */
export type DmAgentReplyLedgerResult = 'drafted' | 'sent' | 'declined' | 'failed' | 'skipped' | 'recalled' | 'reminded';

export interface DmAgentReplySettings {
  enabled: boolean;
  /** 允许代答的同事 open_id 名单。只接 `ou_`，粒度取舍见设计文档待决策项，此处只去重保序。 */
  whitelist: string[];
  /** 承载 daemon 的 bot id；缺省取第一个可用 Bot。 */
  carrierBot?: string;
  /**
   * owner 与本 bot 的单聊会话号——草稿回显的落点。轮询首次需要它时用
   * `sendUserMessage` 发一条提醒，从回执的 `chat_id` 里拿到并落盘；没有它就会
   * 跳过投递而不是默默丢弃（bot 不在同事与 owner 的会话里，不能直接往那边回）。
   */
  ownerDmChatId?: string;
  /**
   * 上一轮扫描走到哪（秒级）。daemon 停过、机器睡过之后从这里续上，
   * 而不是只回看最近 600 秒把中间那一段永久漏掉。
   */
  lastScanSec?: number;
  /**
   * 禁答话题清单：命中就转人工，不出草稿。按子串匹配、大小写不敏感——
   * 「工资」「offer」这类词出现在正文任何位置都算命中，宁可多转一次人工。
   */
  denyTopics?: string[];
  /** 静默时段（当天分钟数，0–1439）。两端相等视为未开启；跨零点照常成立。 */
  quietStartMin?: number;
  quietEndMin?: number;
  /** 名单里的人当初是拿什么加进来的（邮箱 / 手机号）：`ou_` → 原标识，草稿列表用它显示人话。 */
  peerLabels?: Record<string, string>;
  /** 定时自关闭的到期时刻（epoch 秒）。到点由轮询关掉开关并私信告知，不落库就无法跨重启生效。 */
  expiresAtSec?: number;
  /** 临时接管的同事：仍留在名单里，但这段时间不再代答他们（本人自己回）。 */
  pausedPeers?: string[];
  /**
   * 显式放行「carrier bot 没开沙盒也继续代答」。默认关闭（fail closed）：草稿会话
   * 拿着 bot 的工具与文件权限，同事原文是不可信输入，边界不成立时宁可停轮询。
   */
  allowUnsandboxed?: boolean;
  /**
   * 上面那条放行的到期时刻（epoch 秒）。缺省 = 无期限（旧配置升级上来不能因此停轮询）。
   * 到期后自动回到 fail closed：忘了关的窗口有界。
   */
  unsafeAllowUntilSec?: number;
  /**
   * 心跳提醒：草稿放了这么多分钟还没处理，就在 owner 私聊再提醒一次（每份草稿最多一次）。
   * 未设置 = 不提醒。上限 1440 分钟（一天），免得写进一个永远不触发的值。
   */
  remindAfterMin?: number;
}

export interface DmAgentReplyLedgerEntry {
  ts: number;
  sender: string;
  inbound: string;
  outbound?: string;
  confirmed: boolean;
  result: DmAgentReplyLedgerResult;
  messageId?: string;
  /** 同事与 owner 的那条单聊，`/inbox send` 靠它把草稿发给对的人。 */
  dmChatId?: string;
  /**
   * 这条记录回应的是哪条入站私信（`om_`）。草稿列表靠它把「已经发过 / 已经丢弃」的
   * 草稿摘掉——`sent` 行自己的 `messageId` 是发出去那条的 id，对不上入站。
   */
  sourceMessageId?: string;
  error?: string;
}

export interface DmAgentReplyStoreOptions {
  dataDir?: string;
  now?: number;
}

/** 台账保留窗口。默认 30 天。 */
export const DM_AGENT_REPLY_LEDGER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 超过这个体积就顺手清一次过期行，避免长期追加无人回收。 */
const LEDGER_PRUNE_THRESHOLD_BYTES = 512 * 1024;

function settingsFilePath(dataDir?: string): string {
  return join(dataDir ?? config.session.dataDir, 'dm-agent-reply.json');
}

function ledgerFilePath(dataDir?: string): string {
  return join(dataDir ?? config.session.dataDir, 'dm-agent-reply.jsonl');
}

function trimmedList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const values = raw
    .map(value => (typeof value === 'string' ? value.trim() : ''))
    .filter(Boolean);
  return [...new Set(values)];
}

function normalizeDmChatId(raw: unknown): string | undefined {
  return typeof raw === 'string' && /^oc_[A-Za-z0-9_-]{6,}$/.test(raw.trim()) ? raw.trim() : undefined;
}

/** 规范化配置；读不出的字段一律取安全位（未启用、空名单），不编造授权。 */
export function normalizeDmAgentReplySettings(raw: unknown): DmAgentReplySettings {
  const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const carrierBot = typeof entry.carrierBot === 'string' && entry.carrierBot.trim()
    ? entry.carrierBot.trim()
    : undefined;
  const ownerDmChatId = normalizeDmChatId(entry.ownerDmChatId);
  const lastScanSec = typeof entry.lastScanSec === 'number' && Number.isFinite(entry.lastScanSec) && entry.lastScanSec > 0
    ? Math.floor(entry.lastScanSec)
    : undefined;
  const denyTopics = trimmedList(entry.denyTopics);
  const minuteOfDay = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1439 ? Math.floor(value) : undefined;
  const quietStartMin = minuteOfDay(entry.quietStartMin);
  const quietEndMin = minuteOfDay(entry.quietEndMin);
  const expiresAtSec = typeof entry.expiresAtSec === 'number' && Number.isFinite(entry.expiresAtSec) && entry.expiresAtSec > 0
    ? Math.floor(entry.expiresAtSec)
    : undefined;
  const pausedPeers = trimmedList(entry.pausedPeers).filter(id => /^ou_[A-Za-z0-9_-]{6,}$/.test(id));
  const allowUnsandboxed = entry.allowUnsandboxed === true;
  const unsafeAllowUntilSec = typeof entry.unsafeAllowUntilSec === 'number'
    && Number.isFinite(entry.unsafeAllowUntilSec) && entry.unsafeAllowUntilSec > 0
    ? Math.floor(entry.unsafeAllowUntilSec)
    : undefined;
  const remindAfterMin = typeof entry.remindAfterMin === 'number' && Number.isFinite(entry.remindAfterMin)
    && entry.remindAfterMin >= 1 && entry.remindAfterMin <= 1440
    ? Math.floor(entry.remindAfterMin)
    : undefined;
  const peerLabels: Record<string, string> = {};
  if (entry.peerLabels && typeof entry.peerLabels === 'object') {
    for (const [openId, label] of Object.entries(entry.peerLabels as Record<string, unknown>)) {
      if (/^ou_[A-Za-z0-9_-]{6,}$/.test(openId) && typeof label === 'string' && label.trim()) {
        peerLabels[openId] = label.trim().slice(0, 64);
      }
    }
  }
  return {
    enabled: entry.enabled === true,
    whitelist: trimmedList(entry.whitelist),
    ...(carrierBot ? { carrierBot } : {}),
    ...(ownerDmChatId ? { ownerDmChatId } : {}),
    ...(lastScanSec ? { lastScanSec } : {}),
    ...(denyTopics.length > 0 ? { denyTopics } : {}),
    ...(quietStartMin !== undefined && quietEndMin !== undefined ? { quietStartMin, quietEndMin } : {}),
    ...(Object.keys(peerLabels).length > 0 ? { peerLabels } : {}),
    ...(expiresAtSec !== undefined ? { expiresAtSec } : {}),
    ...(pausedPeers.length > 0 ? { pausedPeers } : {}),
    ...(allowUnsandboxed ? { allowUnsandboxed } : {}),
    ...(unsafeAllowUntilSec !== undefined ? { unsafeAllowUntilSec } : {}),
    ...(remindAfterMin !== undefined ? { remindAfterMin } : {}),
  };
}

/** 台账与配置的读取入口：宁可少答一条，不可未经授权替本人说话。 */
function readSettingsSoft(filePath: string): DmAgentReplySettings {
  // 损坏的文件由 helper 隔离成 `.corrupt-*` 留证，而不是被下一次写入静默覆盖。
  return normalizeDmAgentReplySettings(
    readJsonFileSoft<unknown>(filePath, { label: 'dm-agent-reply-settings', fallback: () => undefined }),
  );
}

export function readDmAgentReplySettings(options?: DmAgentReplyStoreOptions): DmAgentReplySettings {
  return readSettingsSoft(settingsFilePath(options?.dataDir));
}

/**
 * 局部更新配置。这份文件只有 daemon 进程写，但仍与其它 worker 共用 dataDir，
 * 因此读改写放进同一把锁里，避免并发写把对方刚落的字段抹掉。
 */
export function updateDmAgentReplySettings(
  patch: Partial<DmAgentReplySettings>,
  options?: DmAgentReplyStoreOptions,
): boolean {
  const filePath = settingsFilePath(options?.dataDir);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    withFileLockSync(filePath, () => {
      const current = readSettingsSoft(filePath);
      const next = normalizeDmAgentReplySettings({
        ...current,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled === true } : {}),
        ...(patch.whitelist !== undefined ? { whitelist: patch.whitelist } : {}),
        ...(patch.carrierBot !== undefined ? { carrierBot: patch.carrierBot } : {}),
        ...(patch.ownerDmChatId !== undefined ? { ownerDmChatId: patch.ownerDmChatId } : {}),
        ...(patch.lastScanSec !== undefined ? { lastScanSec: patch.lastScanSec } : {}),
        ...(patch.denyTopics !== undefined ? { denyTopics: patch.denyTopics } : {}),
        ...(patch.quietStartMin !== undefined ? { quietStartMin: patch.quietStartMin } : {}),
        ...(patch.quietEndMin !== undefined ? { quietEndMin: patch.quietEndMin } : {}),
        ...(patch.peerLabels !== undefined ? { peerLabels: patch.peerLabels } : {}),
        ...(patch.expiresAtSec !== undefined ? { expiresAtSec: patch.expiresAtSec } : {}),
        ...(patch.pausedPeers !== undefined ? { pausedPeers: patch.pausedPeers } : {}),
        ...(patch.allowUnsandboxed !== undefined ? { allowUnsandboxed: patch.allowUnsandboxed } : {}),
        ...(patch.unsafeAllowUntilSec !== undefined ? { unsafeAllowUntilSec: patch.unsafeAllowUntilSec } : {}),
        ...(patch.remindAfterMin !== undefined ? { remindAfterMin: patch.remindAfterMin } : {}),
      });
      atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      return next;
    });
    return true;
  } catch {
    return false;
  }
}

function renderLedgerLine(entry: DmAgentReplyLedgerEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

function parseLedgerLine(line: string): DmAgentReplyLedgerEntry | null {
  try {
    const raw = JSON.parse(line) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const entry = raw as Record<string, unknown>;
    const ts = typeof entry.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : NaN;
    const sender = typeof entry.sender === 'string' ? entry.sender : '';
    const inbound = typeof entry.inbound === 'string' ? entry.inbound : '';
    if (!Number.isFinite(ts) || !sender || !inbound) return null;
    const result = entry.result;
    return {
      ts,
      sender,
      inbound,
      ...(typeof entry.outbound === 'string' ? { outbound: entry.outbound } : {}),
      confirmed: entry.confirmed === true,
      result: result === 'drafted' || result === 'sent' || result === 'declined' || result === 'failed'
        || result === 'skipped' || result === 'recalled' || result === 'reminded'
        ? result : 'sent',
      ...(typeof entry.messageId === 'string' ? { messageId: entry.messageId } : {}),
      ...(typeof entry.dmChatId === 'string' && /^oc_/.test(entry.dmChatId) ? { dmChatId: entry.dmChatId } : {}),
      ...(typeof entry.sourceMessageId === 'string' && /^om_/.test(entry.sourceMessageId) ? { sourceMessageId: entry.sourceMessageId } : {}),
      ...(typeof entry.error === 'string' ? { error: entry.error } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 追加一条台账。这里是本能力唯一允许替本人对外发言的证据链，写失败必须让调用方知道——
 * 宁可停下来报错，也不能出现「已经发出去了却查不到记录」。
 * 单进程串行追加，行级 append 足够；体积超阈值时顺带清一次过期行。
 */
export function appendDmAgentReplyLedger(
  entry: DmAgentReplyLedgerEntry,
  options?: DmAgentReplyStoreOptions,
): boolean {
  const filePath = ledgerFilePath(options?.dataDir);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    appendFileSync(filePath, renderLedgerLine(entry), { mode: 0o600 });
    if (existsSync(filePath) && statSync(filePath).size > LEDGER_PRUNE_THRESHOLD_BYTES) pruneDmAgentReplyLedger(options);
    return true;
  } catch {
    return false;
  }
}

function readLedgerEntries(filePath: string): DmAgentReplyLedgerEntry[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf-8')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .map(parseLedgerLine)
    .filter((entry): entry is DmAgentReplyLedgerEntry => entry !== null);
}

/** 读取仍在保留期内的台账，按时间倒序（最新在前）。 */
export function readDmAgentReplyLedger(options?: DmAgentReplyStoreOptions): DmAgentReplyLedgerEntry[] {
  const cutoff = (options?.now ?? Date.now()) - DM_AGENT_REPLY_LEDGER_RETENTION_MS;
  try {
    return readLedgerEntries(ledgerFilePath(options?.dataDir))
      .filter(entry => entry.ts >= cutoff)
      .sort((a, b) => b.ts - a.ts);
  } catch {
    return [];
  }
}

function pruneDmAgentReplyLedger(options?: DmAgentReplyStoreOptions): void {
  const filePath = ledgerFilePath(options?.dataDir);
  const cutoff = (options?.now ?? Date.now()) - DM_AGENT_REPLY_LEDGER_RETENTION_MS;
  mkdirSync(dirname(filePath), { recursive: true });
  withFileLockSync(filePath, () => {
    const kept = readLedgerEntries(filePath).filter(entry => entry.ts >= cutoff);
    atomicWriteFileSync(filePath, kept.map(renderLedgerLine).join(''), { mode: 0o600 });
  });
}

/** 清空台账（页面与 `/inbox clear` 用）。返回是否写盘成功。 */
export function clearDmAgentReplyLedger(options?: DmAgentReplyStoreOptions): boolean {
  const filePath = ledgerFilePath(options?.dataDir);
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    withFileLockSync(filePath, () => {
      writeFileSync(filePath, '', { mode: 0o600 });
    });
    return true;
  } catch {
    return false;
  }
}
