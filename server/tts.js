/**
 * 本机语音播报（macOS say）
 * 仅在开服机器上播放，客户端不播
 */

const { spawn } = require('child_process');

/** @type {string[]} */
const queue = [];
let speaking = false;

/** 优先普通话音色 */
const VOICE_CANDIDATES = ['Tingting', 'Eddy', 'Shelley', 'Sandy', 'Meijia'];

/** @type {string | null} */
let resolvedVoice = null;
let voiceResolved = false;

/**
 * 探测可用中文语音
 * @returns {Promise<string | null>}
 */
function resolveVoice() {
  if (voiceResolved) return Promise.resolve(resolvedVoice);
  return new Promise((resolve) => {
    const child = spawn('say', ['-v', '?'], { stdio: ['ignore', 'pipe', 'pipe'] });
    /** @type {Buffer[]} */
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.on('error', (err) => {
      console.error('[tts] 无法执行 say（仅 macOS 本机播报）:', err.message);
      voiceResolved = true;
      resolvedVoice = null;
      resolve(null);
    });
    child.on('close', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      for (const name of VOICE_CANDIDATES) {
        // say -v ? 输出形如 "Tingting            zh_CN"
        if (new RegExp(`^${name}\\s`, 'm').test(text) || text.includes(`${name} `)) {
          resolvedVoice = name;
          break;
        }
      }
      if (!resolvedVoice && /zh_CN/.test(text)) {
        const m = text.match(/^(\S+)\s+zh_CN/m);
        if (m) resolvedVoice = m[1];
      }
      voiceResolved = true;
      console.log('[tts] 选用语音:', resolvedVoice || '（系统默认）');
      resolve(resolvedVoice);
    });
  });
}

/**
 * @param {string} text
 */
function enqueue(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return;
  queue.push(trimmed);
  console.log('[tts] 入队:', trimmed, '队列长度=', queue.length);
  pump();
}

async function pump() {
  if (speaking) return;
  const next = queue.shift();
  if (!next) return;
  speaking = true;
  const voice = await resolveVoice();
  /** @type {string[]} */
  const args = voice ? ['-v', voice, next] : [next];
  console.log('[tts] 播报:', next);
  const child = spawn('say', args, { stdio: 'ignore' });
  const done = () => {
    speaking = false;
    pump();
  };
  child.on('error', (err) => {
    console.error('[tts] 播报失败:', err.message);
    done();
  });
  child.on('close', done);
}

/**
 * 根据流水条目生成「谁付款给谁多少钱」
 * @param {{ fromNickname: string, toNickname: string, amount: number }} entry
 * @returns {string}
 */
function formatPaySpeech(entry) {
  return `${entry.fromNickname}付款给${entry.toNickname}${entry.amount}`;
}

/**
 * 向所有人收/付款：多笔流水合并为单次播报文案
 * - 付款：张三向所有人各付款100
 * - 收款：张三向所有人各收款100
 * @param {Array<{ fromId: string, toId: string, amount: number, type?: string }>} entries
 * @param {(id: string) => string} nicknameOf
 * @returns {string}
 */
function formatBulkPaySpeech(entries, nicknameOf) {
  const first = entries[0];
  const amount = first.amount;
  // receiveAll：每人→操作者；payAll：操作者→每人
  if (first.type === 'receive') {
    const actorName = nicknameOf(first.toId);
    return `${actorName}向所有人各收款${amount}`;
  }
  const actorName = nicknameOf(first.fromId);
  return `${actorName}向所有人各付款${amount}`;
}

/**
 * 播报转账；向所有人（多笔或 note=all）合并为一次播报
 * @param {Array<{ fromId: string, toId: string, amount: number, type?: string, note?: string }>} entries
 * @param {(id: string) => string} nicknameOf
 */
function announceTransfers(entries, nicknameOf) {
  if (!entries || entries.length === 0) {
    console.log('[tts] announceTransfers: 无流水，跳过播报');
    return;
  }
  // 向所有人收付款：合并为一次播报，避免 N 人连播 N 句
  const isBulk =
    entries.length > 1 || (entries.length === 1 && entries[0].note === 'all');
  if (isBulk) {
    const text = formatBulkPaySpeech(entries, nicknameOf);
    console.log(
      `[tts] 合并播报（向所有人）笔数=${entries.length} type=${entries[0].type}`
    );
    enqueue(text);
    return;
  }
  for (const e of entries) {
    enqueue(
      formatPaySpeech({
        fromNickname: nicknameOf(e.fromId),
        toNickname: nicknameOf(e.toId),
        amount: e.amount,
      })
    );
  }
}

module.exports = {
  enqueue,
  announceTransfers,
  formatPaySpeech,
  formatBulkPaySpeech,
  resolveVoice,
};
