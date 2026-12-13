import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendDmAgentReplyLedger,
  clearDmAgentReplyLedger,
  DM_AGENT_REPLY_LEDGER_RETENTION_MS,
  normalizeDmAgentReplySettings,
  readDmAgentReplyLedger,
  readDmAgentReplySettings,
  updateDmAgentReplySettings,
  type DmAgentReplyLedgerEntry,
} from '../src/services/dm-agent-reply-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function ledgerEntry(overrides: Partial<DmAgentReplyLedgerEntry> = {}): DmAgentReplyLedgerEntry {
  return {
    ts: Date.now(),
    sender: 'ou_colleague',
    inbound: '这个接口几点能好',
    confirmed: true,
    result: 'sent',
    ...overrides,
  };
}

describe('dm-agent-reply-store', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dm-agent-reply-test-'));
  });

  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('没有配置文件时按未启用处理', () => {
    expect(readDmAgentReplySettings({ dataDir: dir })).toEqual({
      enabled: false,
      whitelist: [],
    });
  });

  it('配置文件读不出来时同样按未启用，不把可疑状态当成授权', () => {
    writeFileSync(join(dir, 'dm-agent-reply.json'), '{ not json', 'utf-8');
    expect(readDmAgentReplySettings({ dataDir: dir }).enabled).toBe(false);
  });

  it('归一化只认显式 true，名单去重去空白，无关字段不拾取', () => {
    const normalized = normalizeDmAgentReplySettings({
      enabled: 'yes',
      whitelist: [' ou_a ', '', 'ou_b', 'ou_a', null, 7],
      confirmMode: 'yolo',
      carrierBot: '  ',
    });
    expect(normalized).toEqual({ enabled: false, whitelist: ['ou_a', 'ou_b'] });
  });

  it('局部更新不会抹掉未提交的字段', () => {
    expect(updateDmAgentReplySettings({ whitelist: ['ou_a', 'ou_b'] }, { dataDir: dir })).toBe(true);
    expect(updateDmAgentReplySettings({ enabled: true }, { dataDir: dir })).toBe(true);
    expect(readDmAgentReplySettings({ dataDir: dir })).toEqual({
      enabled: true,
      whitelist: ['ou_a', 'ou_b'],
    });
  });

  it('配置落盘为 0600：里面是可直接替本人发言的名单', () => {
    updateDmAgentReplySettings({ enabled: true, whitelist: ['ou_a'] }, { dataDir: dir });
    const mode = statSync(join(dir, 'dm-agent-reply.json')).mode & 0o777;
    expect(mode & 0o077).toBe(0);
  });

  it('配置损坏时先留原件副本再重建，不静默丢掉用户的名单', () => {
    const filePath = join(dir, 'dm-agent-reply.json');
    writeFileSync(filePath, '{"enabled":true,"whitelist":["ou_keepme"]', 'utf-8');
    expect(updateDmAgentReplySettings({ enabled: false }, { dataDir: dir })).toBe(true);
    const backups = readdirSync(dir).filter(name => name.includes('.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(dir, backups[0]), 'utf-8')).toContain('ou_keepme');
  });

  it('台账按时间倒序读取，超保留窗口的条目不再返回', () => {
    const now = Date.now();
    appendDmAgentReplyLedger(ledgerEntry({ ts: now - 6 * DAY_MS, inbound: '旧的' }), { dataDir: dir });
    appendDmAgentReplyLedger(ledgerEntry({ ts: now - DAY_MS, inbound: '新的' }), { dataDir: dir });
    appendDmAgentReplyLedger(
      ledgerEntry({ ts: now - DM_AGENT_REPLY_LEDGER_RETENTION_MS - DAY_MS, inbound: '过期的' }),
      { dataDir: dir },
    );
    const entries = readDmAgentReplyLedger({ dataDir: dir, now });
    expect(entries.map(entry => entry.inbound)).toEqual(['新的', '旧的']);
  });

  it('台账里无法解析的行被跳过，不影响其余记录读出', () => {
    const filePath = join(dir, 'dm-agent-reply.jsonl');
    mkdirSync(dir, { recursive: true });
    appendFileSync(filePath, 'garbage-line\n');
    appendDmAgentReplyLedger(ledgerEntry({ ts: Date.now() }), { dataDir: dir });
    appendFileSync(filePath, '{"ts":' + Date.now() + '}\n');
    const entries = readDmAgentReplyLedger({ dataDir: dir });
    expect(entries).toHaveLength(1);
    expect(entries[0].sender).toBe('ou_colleague');
  });

  it('台账落盘为 0600，且记录内容足以自证是谁、说了什么、有没有经确认', () => {
    appendDmAgentReplyLedger(
      ledgerEntry({ outbound: '下午三点前', messageId: 'om_x', result: 'sent', confirmed: false }),
      { dataDir: dir },
    );
    const mode = statSync(join(dir, 'dm-agent-reply.jsonl')).mode & 0o777;
    expect(mode & 0o077).toBe(0);
    const [entry] = readDmAgentReplyLedger({ dataDir: dir });
    expect(entry).toMatchObject({ outbound: '下午三点前', messageId: 'om_x', confirmed: false, result: 'sent' });
  });

  it('清空台账后读不到记录，但文件仍在', () => {
    appendDmAgentReplyLedger(ledgerEntry(), { dataDir: dir });
    expect(readDmAgentReplyLedger({ dataDir: dir })).toHaveLength(1);
    expect(clearDmAgentReplyLedger({ dataDir: dir })).toBe(true);
    expect(readDmAgentReplyLedger({ dataDir: dir })).toEqual([]);
    expect(existsSync(join(dir, 'dm-agent-reply.jsonl'))).toBe(true);
  });

  it('回显会话号只认 oc_ 形态：写坏了宁可回落到未设置，也别拿可疑会话当落点', () => {
    expect(updateDmAgentReplySettings({ ownerDmChatId: 'oc_echo_1' }, { dataDir: dir })).toBe(true);
    expect(readDmAgentReplySettings({ dataDir: dir }).ownerDmChatId).toBe('oc_echo_1');
    // 手工改坏时字段直接消失而不是留一个畸形值：轮询见空会重新引导一次回显会话，
    // 宁可多花一次调用，也不能把草稿投到一条说不清是谁的会话里。
    expect(updateDmAgentReplySettings({ ownerDmChatId: 'not-a-chat' }, { dataDir: dir })).toBe(true);
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('ownerDmChatId');
  });

  it('静默时段只认 0–1439 的整分钟，坏值整对作废而不是留半截', () => {
    updateDmAgentReplySettings({ quietStartMin: 1320, quietEndMin: 480 }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir })).toMatchObject({ quietStartMin: 1320, quietEndMin: 480 });
    updateDmAgentReplySettings({ quietStartMin: 2000, quietEndMin: 480 }, { dataDir: dir });
    // 起止必须成对有效：起点被判定无效就整对不落，不留下一个「只静默收尾」的畸形区间。
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('quietStartMin');
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('quietEndMin');
  });

  it('名单标签只收 ou_ 键，超长截断、空值丢弃', () => {
    updateDmAgentReplySettings({
      peerLabels: {
        ou_zhangsan: '  zhang@example.com  ',
        'not-ou': 'x@example.com',
        ou_lisi: '   ',
      },
    }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir }).peerLabels).toEqual({ ou_zhangsan: 'zhang@example.com' });
  });

  it('到期时刻只认正数秒，接管名单只收 ou_ 形态', () => {
    updateDmAgentReplySettings({ expiresAtSec: 1_797_000_000, pausedPeers: ['ou_paused', 'bad', 'ou_paused'] }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir })).toMatchObject({
      expiresAtSec: 1_797_000_000,
      pausedPeers: ['ou_paused'],
    });
    updateDmAgentReplySettings({ expiresAtSec: 0 }, { dataDir: dir });
    // 0 表示「没有定时自关闭」，落盘后整字段消失，不能留一个 0 让调用方误判已到期。
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('expiresAtSec');
  });

  it('未开沙盒的放行开关只认显式 true，写了别的值不生效', () => {
    updateDmAgentReplySettings({ allowUnsandboxed: true }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir }).allowUnsandboxed).toBe(true);
    updateDmAgentReplySettings({ allowUnsandboxed: false }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('allowUnsandboxed');
  });

  it('放行期限随开关落盘，撤销时一起清掉', () => {
    updateDmAgentReplySettings({ allowUnsandboxed: true, unsafeAllowUntilSec: 1797000000 }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir }).unsafeAllowUntilSec).toBe(1797000000);
    // 0 与负数都不落盘：缺字段才是「无期限」，留一个 0 会被读成已到期。
    updateDmAgentReplySettings({ unsafeAllowUntilSec: 0 }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('unsafeAllowUntilSec');
  });

  it('remindAfterMin 只认 1–1440 的整数，0 与超界都不落盘', () => {
    updateDmAgentReplySettings({ remindAfterMin: 30 }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir }).remindAfterMin).toBe(30);
    updateDmAgentReplySettings({ remindAfterMin: 0 }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('remindAfterMin');
    updateDmAgentReplySettings({ remindAfterMin: 5000 }, { dataDir: dir });
    expect(readDmAgentReplySettings({ dataDir: dir })).not.toHaveProperty('remindAfterMin');
  });

  it('台账认 reminded 行：心跳去重靠它', () => {
    const now = Date.now();
    appendDmAgentReplyLedger(
      ledgerEntry({ ts: now, result: 'reminded', sourceMessageId: 'om_in' }),
      { dataDir: dir },
    );
    expect(readDmAgentReplyLedger({ dataDir: dir }).map(entry => entry.result)).toEqual(['reminded']);
  });

  it('台账认 sent 与 recalled：撤回列表要靠它们才读得出来', () => {
    const now = Date.now();
    appendDmAgentReplyLedger(ledgerEntry({ ts: now, result: 'sent', confirmed: true, messageId: 'om_s1' }), { dataDir: dir });
    appendDmAgentReplyLedger(ledgerEntry({ ts: now - 1000, result: 'recalled', confirmed: true, messageId: 'om_s0' }), { dataDir: dir });
    expect(readDmAgentReplyLedger({ dataDir: dir }).map(entry => entry.result)).toEqual(['sent', 'recalled']);
  });

  it('台账只认 om_ 形式的 sourceMessageId：草稿靠它摘掉已发/已丢的行', () => {
    const now = Date.now();
    appendDmAgentReplyLedger(
      ledgerEntry({ ts: now, result: 'sent', confirmed: true, messageId: 'om_out', sourceMessageId: 'om_in' }),
      { dataDir: dir },
    );
    appendDmAgentReplyLedger(
      ledgerEntry({ ts: now - 1000, result: 'sent', confirmed: true, messageId: 'om_out2', sourceMessageId: 'not-a-message' }),
      { dataDir: dir },
    );
    const [good, bad] = readDmAgentReplyLedger({ dataDir: dir });
    expect(good).toMatchObject({ sourceMessageId: 'om_in' });
    expect(bad).not.toHaveProperty('sourceMessageId');
  });

  it('台账留住草稿落点与 drafted 态，/inbox send 才找得到该发给谁', () => {
    const now = Date.now();
    appendDmAgentReplyLedger(
      ledgerEntry({ ts: now, result: 'drafted', confirmed: false, messageId: 'om_q', dmChatId: 'oc_target' }),
      { dataDir: dir },
    );
    appendDmAgentReplyLedger(ledgerEntry({ ts: now - 1000, result: 'drafted', dmChatId: 'gsfd_chat' }), { dataDir: dir });
    const [fresh, stale] = readDmAgentReplyLedger({ dataDir: dir });
    expect(stale).not.toHaveProperty('dmChatId');
    expect(fresh).toMatchObject({
      result: 'drafted', confirmed: false, messageId: 'om_q', dmChatId: 'oc_target',
    });
  });
});
