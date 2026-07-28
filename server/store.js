/**
 * 麻将记账状态管理
 * - 用户按昵称续连，断线保留余额
 * - 收付款立即生效，允许负余额
 * - 全局流水落盘到 data/state.json
 */

const fs = require('fs');
const path = require('path');

/**
 * @typedef {object} User
 * @property {string} id
 * @property {string} nickname
 * @property {number} balance
 * @property {string | null} socketId
 */

/**
 * @typedef {object} HistoryEntry
 * @property {string} id
 * @property {number} ts
 * @property {'pay'|'receive'} type
 * @property {string} fromId
 * @property {string} toId
 * @property {number} amount
 * @property {string} [note]
 */

/**
 * 金额取整（只允许整数）
 * @param {number} n
 * @returns {number}
 */
function roundMoney(n) {
  return Math.trunc(Number(n));
}

/**
 * @param {unknown} amount
 * @returns {{ ok: true, amount: number } | { ok: false, reason: string }}
 */
function parseAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, reason: '金额必须为正整数' };
  }
  if (!Number.isInteger(n)) {
    return { ok: false, reason: '金额必须为正整数' };
  }
  return { ok: true, amount: n };
}

class MoneyStore {
  /**
   * @param {{ defaultBalance: number, statePath: string }} options
   */
  constructor(options) {
    /** @type {number} */
    this.defaultBalance = Number(options.defaultBalance) || 1000;
    /** @type {string} */
    this.statePath = options.statePath;
    /** @type {Map<string, User>} */
    this.users = new Map();
    /** @type {HistoryEntry[]} */
    this.history = [];
    /** @type {number} */
    this.nextUserSeq = 1;
    /** @type {number} */
    this.nextTxSeq = 1;
    this.load();
  }

  // #region 持久化

  load() {
    try {
      if (!fs.existsSync(this.statePath)) {
        console.log('[store] 无落盘文件，使用空状态启动');
        return;
      }
      const raw = fs.readFileSync(this.statePath, 'utf8');
      const data = JSON.parse(raw);
      this.users.clear();
      for (const u of data.users || []) {
        this.users.set(u.id, {
          id: u.id,
          nickname: u.nickname,
          balance: roundMoney(u.balance),
          socketId: null,
        });
      }
      this.history = Array.isArray(data.history) ? data.history : [];
      this.nextUserSeq = Number(data.nextUserSeq) || this.users.size + 1;
      this.nextTxSeq = Number(data.nextTxSeq) || this.history.length + 1;
      console.log(
        `[store] 已加载用户 ${this.users.size} 人，流水 ${this.history.length} 条`
      );
    } catch (err) {
      console.error('[store] 加载落盘失败，使用空状态:', err);
      this.users.clear();
      this.history = [];
      this.nextUserSeq = 1;
      this.nextTxSeq = 1;
    }
  }

  save() {
    const dir = path.dirname(this.statePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    /** @type {object} */
    const payload = {
      users: [...this.users.values()].map((u) => ({
        id: u.id,
        nickname: u.nickname,
        balance: u.balance,
      })),
      history: this.history,
      nextUserSeq: this.nextUserSeq,
      nextTxSeq: this.nextTxSeq,
    };
    const tmpPath = `${this.statePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.statePath);
    console.log(
      `[store] 已落盘：用户 ${this.users.size}，流水 ${this.history.length}`
    );
  }

  // #endregion

  // #region 用户

  /**
   * @param {string} nickname
   * @returns {User | undefined}
   */
  findByNickname(nickname) {
    const key = String(nickname || '').trim();
    for (const u of this.users.values()) {
      if (u.nickname === key) return u;
    }
    return undefined;
  }

  /**
   * @param {string} socketId
   * @returns {User | undefined}
   */
  findBySocketId(socketId) {
    for (const u of this.users.values()) {
      if (u.socketId === socketId) return u;
    }
    return undefined;
  }

  /**
   * @param {string} id
   * @returns {User | undefined}
   */
  getUser(id) {
    return this.users.get(id);
  }

  /**
   * 按昵称加入或续连；若昵称已在线则返回旧 socketId 供踢线
   * @param {string} socketId
   * @param {string} nickname
   * @returns {{ ok: true, user: User, kickedSocketId: string | null } | { ok: false, reason: string }}
   */
  joinByNickname(socketId, nickname) {
    const trimmed = String(nickname || '').trim().slice(0, 16);
    if (!trimmed) {
      return { ok: false, reason: '昵称不能为空' };
    }

    let user = this.findByNickname(trimmed);
    /** @type {string | null} */
    let kickedSocketId = null;

    if (user) {
      if (user.socketId && user.socketId !== socketId) {
        kickedSocketId = user.socketId;
        console.log(
          `[store] 昵称「${trimmed}」被新连接接管，踢旧 socket=${kickedSocketId}`
        );
      }
      user.socketId = socketId;
      console.log(
        `[store] 续连用户 ${user.id}「${user.nickname}」余额=${user.balance}`
      );
    } else {
      const id = `u${this.nextUserSeq++}`;
      user = {
        id,
        nickname: trimmed,
        balance: roundMoney(this.defaultBalance),
        socketId,
      };
      this.users.set(id, user);
      this.save();
      console.log(
        `[store] 新建用户 ${id}「${trimmed}」初始余额=${user.balance}`
      );
    }

    return { ok: true, user, kickedSocketId };
  }

  /**
   * 断线：只清 socket，不删用户
   * @param {string} socketId
   * @returns {User | null}
   */
  detachSocket(socketId) {
    const user = this.findBySocketId(socketId);
    if (!user) return null;
    console.log(`[store] 用户「${user.nickname}」断线，保留余额=${user.balance}`);
    user.socketId = null;
    return user;
  }

  /**
   * 除自己外所有已登记用户（含离线）
   * @param {string} selfId
   * @returns {User[]}
   */
  listOthers(selfId) {
    return [...this.users.values()].filter((u) => u.id !== selfId);
  }

  /**
   * 下拉可选的最大金额：全场最大余额与默认余额取大，至少为 1
   * @returns {number}
   */
  getMaxMoney() {
    let maxMoney = Math.max(1, Math.trunc(this.defaultBalance));
    for (const u of this.users.values()) {
      if (u.balance > maxMoney) maxMoney = Math.trunc(u.balance);
    }
    return maxMoney;
  }

  /**
   * @param {unknown} rawAmount
   * @returns {{ ok: true, amount: number } | { ok: false, reason: string }}
   */
  _validateAmount(rawAmount) {
    const parsed = parseAmount(rawAmount);
    if (!parsed.ok) return parsed;
    const maxMoney = this.getMaxMoney();
    if (parsed.amount > maxMoney) {
      return { ok: false, reason: `金额不能超过当前最大钱数 ${maxMoney}` };
    }
    return parsed;
  }

  // #endregion

  // #region 转账

  /**
   * @param {string} fromId
   * @param {string} toId
   * @param {number} amount
   * @param {'pay'|'receive'} type
   * @param {string} [note]
   * @returns {HistoryEntry}
   */
  _applyTransfer(fromId, toId, amount, type, note) {
    const from = this.users.get(fromId);
    const to = this.users.get(toId);
    if (!from || !to) {
      throw new Error('用户不存在');
    }
    from.balance = roundMoney(from.balance - amount);
    to.balance = roundMoney(to.balance + amount);
    /** @type {HistoryEntry} */
    const entry = {
      id: `t${this.nextTxSeq++}`,
      ts: Date.now(),
      type,
      fromId,
      toId,
      amount,
    };
    if (note) entry.note = note;
    this.history.push(entry);
    console.log(
      `[store] 转账 ${entry.id} type=${type} ${from.nickname}→${to.nickname} amount=${amount} ` +
        `余额: ${from.nickname}=${from.balance}, ${to.nickname}=${to.balance}`
    );
    return entry;
  }

  /**
   * 付款：我付给对方
   * @param {string} actorId
   * @param {string} targetId
   * @param {unknown} rawAmount
   * @returns {{ ok: true, entries: HistoryEntry[] } | { ok: false, reason: string }}
   */
  pay(actorId, targetId, rawAmount) {
    const parsed = this._validateAmount(rawAmount);
    if (!parsed.ok) return parsed;
    if (targetId === actorId) {
      return { ok: false, reason: '不能向自己付款' };
    }
    const target = this.users.get(targetId);
    if (!target) return { ok: false, reason: '目标用户不存在' };
    const actor = this.users.get(actorId);
    if (!actor) return { ok: false, reason: '请先加入' };

    const entry = this._applyTransfer(
      actorId,
      targetId,
      parsed.amount,
      'pay'
    );
    this.save();
    return { ok: true, entries: [entry] };
  }

  /**
   * 收款：对方付给我（无需对方确认）
   * @param {string} actorId
   * @param {string} targetId
   * @param {unknown} rawAmount
   * @returns {{ ok: true, entries: HistoryEntry[] } | { ok: false, reason: string }}
   */
  receive(actorId, targetId, rawAmount) {
    const parsed = this._validateAmount(rawAmount);
    if (!parsed.ok) return parsed;
    if (targetId === actorId) {
      return { ok: false, reason: '不能向自己收款' };
    }
    const target = this.users.get(targetId);
    if (!target) return { ok: false, reason: '目标用户不存在' };
    const actor = this.users.get(actorId);
    if (!actor) return { ok: false, reason: '请先加入' };

    // 对方 → 我
    const entry = this._applyTransfer(
      targetId,
      actorId,
      parsed.amount,
      'receive'
    );
    this.save();
    return { ok: true, entries: [entry] };
  }

  /**
   * 向所有其他人付款（每人金额 X）
   * @param {string} actorId
   * @param {unknown} rawAmount
   * @returns {{ ok: true, entries: HistoryEntry[] } | { ok: false, reason: string }}
   */
  payAll(actorId, rawAmount) {
    const parsed = this._validateAmount(rawAmount);
    if (!parsed.ok) return parsed;
    const actor = this.users.get(actorId);
    if (!actor) return { ok: false, reason: '请先加入' };
    const others = this.listOthers(actorId);
    if (others.length === 0) {
      return { ok: false, reason: '没有其他用户' };
    }
    /** @type {HistoryEntry[]} */
    const entries = [];
    for (const other of others) {
      entries.push(
        this._applyTransfer(actorId, other.id, parsed.amount, 'pay', 'all')
      );
    }
    this.save();
    return { ok: true, entries };
  }

  /**
   * 向所有其他人收款（每人金额 X）
   * @param {string} actorId
   * @param {unknown} rawAmount
   * @returns {{ ok: true, entries: HistoryEntry[] } | { ok: false, reason: string }}
   */
  receiveAll(actorId, rawAmount) {
    const parsed = this._validateAmount(rawAmount);
    if (!parsed.ok) return parsed;
    const actor = this.users.get(actorId);
    if (!actor) return { ok: false, reason: '请先加入' };
    const others = this.listOthers(actorId);
    if (others.length === 0) {
      return { ok: false, reason: '没有其他用户' };
    }
    /** @type {HistoryEntry[]} */
    const entries = [];
    for (const other of others) {
      entries.push(
        this._applyTransfer(other.id, actorId, parsed.amount, 'receive', 'all')
      );
    }
    this.save();
    return { ok: true, entries };
  }

  // #endregion

  // #region 序列化

  /**
   * @param {string | null} viewerId
   * @returns {object}
   */
  serializeState(viewerId) {
    const users = [...this.users.values()].map((u) => ({
      id: u.id,
      nickname: u.nickname,
      balance: u.balance,
      online: Boolean(u.socketId),
    }));
    // 新流水在前
    const history = [...this.history].reverse().map((h) => ({
      id: h.id,
      ts: h.ts,
      type: h.type,
      fromId: h.fromId,
      toId: h.toId,
      amount: h.amount,
      note: h.note || null,
      fromNickname: this.users.get(h.fromId)?.nickname || '?',
      toNickname: this.users.get(h.toId)?.nickname || '?',
    }));
    const me = viewerId ? this.users.get(viewerId) : null;
    const maxMoney = this.getMaxMoney();
    return {
      me: me
        ? {
            id: me.id,
            nickname: me.nickname,
            balance: me.balance,
          }
        : null,
      users,
      history,
      maxMoney,
    };
  }

  // #endregion
}

module.exports = { MoneyStore, roundMoney, parseAmount };
