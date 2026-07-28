/**
 * 麻将记账前端
 * - 昵称存 localStorage，自动续连
 * - 流程：点收付款 → 弹金额选择 → 再确认 → 提交；语音由开服本机播报
 */

(function () {
  'use strict';

  const STORAGE_KEY = 'mahjong_nickname';

  // 收付款按钮旁的内联 SVG：付款=钱出去(↑)，收款=钱进来(↓)
  const ICON_PAY =
    '<svg class="btn-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">' +
    '<path fill="currentColor" d="M8 14.5a.75.75 0 0 1-.75-.75V5.56L4.53 8.28a.75.75 0 0 1-1.06-1.06l4-4a.75.75 0 0 1 1.06 0l4 4a.75.75 0 1 1-1.06 1.06L8.75 5.56v8.19a.75.75 0 0 1-.75.75z"/>' +
    '</svg>';
  const ICON_RECV =
    '<svg class="btn-icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">' +
    '<path fill="currentColor" d="M8 1.5a.75.75 0 0 1 .75.75v8.19l2.72-2.72a.75.75 0 1 1 1.06 1.06l-4 4a.75.75 0 0 1-1.06 0l-4-4a.75.75 0 0 1 1.06-1.06l2.72 2.72V2.25A.75.75 0 0 1 8 1.5z"/>' +
    '</svg>';

  /**
   * 给按钮填入图标 + 文案（innerHTML，图标为固定 SVG 常量）
   * @param {HTMLButtonElement} btn
   * @param {'pay'|'receive'} kind
   * @param {string} label
   */
  function setActionButtonContent(btn, kind, label) {
    const icon = kind === 'pay' ? ICON_PAY : ICON_RECV;
    btn.innerHTML = icon + '<span class="btn-label">' + label + '</span>';
    console.log('[ui] 设置操作按钮内容', kind, label);
  }

  /** @type {import('socket.io-client').Socket} */
  const socket = io({
    autoConnect: true,
    reconnection: true,
  });

  /** @type {object | null} */
  let state = null;

  /** @type {(() => void) | null} */
  let pendingConfirm = null;

  /**
   * 金额选择弹窗的待办：选完金额后进入确认
   * @type {{ kind: 'pay'|'receive', targetId: string, buildConfirmMessage: (amount: number) => string } | null}
   */
  let pendingAmountAction = null;

  // #region DOM

  const viewJoin = /** @type {HTMLElement} */ (document.getElementById('view-join'));
  const viewMain = /** @type {HTMLElement} */ (document.getElementById('view-main'));
  const joinForm = /** @type {HTMLFormElement} */ (document.getElementById('join-form'));
  const nicknameInput = /** @type {HTMLInputElement} */ (document.getElementById('nickname-input'));
  const joinError = /** @type {HTMLElement} */ (document.getElementById('join-error'));
  const meName = /** @type {HTMLElement} */ (document.getElementById('me-name'));
  const meBalance = /** @type {HTMLElement} */ (document.getElementById('me-balance'));
  const userList = /** @type {HTMLElement} */ (document.getElementById('user-list'));
  const usersTitle = /** @type {HTMLElement} */ (document.getElementById('users-title'));
  const historyList = /** @type {HTMLElement} */ (document.getElementById('history-list'));
  const btnPayAll = /** @type {HTMLButtonElement} */ (document.getElementById('btn-pay-all'));
  const btnRecvAll = /** @type {HTMLButtonElement} */ (document.getElementById('btn-recv-all'));
  const btnChangeName = /** @type {HTMLButtonElement} */ (document.getElementById('btn-change-name'));

  const amountOverlay = /** @type {HTMLElement} */ (document.getElementById('amount-overlay'));
  const amountTitle = /** @type {HTMLElement} */ (document.getElementById('amount-title'));
  const amountHint = /** @type {HTMLElement} */ (document.getElementById('amount-hint'));
  const amountGrid = /** @type {HTMLElement} */ (document.getElementById('amount-grid'));
  const amountCancel = /** @type {HTMLButtonElement} */ (document.getElementById('amount-cancel'));

  const overlay = /** @type {HTMLElement} */ (document.getElementById('confirm-overlay'));
  const confirmMessage = /** @type {HTMLElement} */ (document.getElementById('confirm-message'));
  const confirmOk = /** @type {HTMLButtonElement} */ (document.getElementById('confirm-ok'));
  const confirmCancel = /** @type {HTMLButtonElement} */ (document.getElementById('confirm-cancel'));

  // #endregion

  /**
   * @param {'join'|'main'} name
   */
  function showView(name) {
    viewJoin.classList.toggle('view-active', name === 'join');
    viewMain.classList.toggle('view-active', name === 'main');
    console.log('[ui] 切换视图 →', name);
  }

  /**
   * @param {number} n
   * @returns {string}
   */
  function formatMoney(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return String(Math.trunc(v));
  }

  /**
   * 当前可选最大金额：全场最大钱包余额（服务端下发），至少为 1
   * @returns {number}
   */
  function getMaxMoney() {
    const m = state && Number(state.maxMoney);
    if (Number.isFinite(m) && m >= 1) return Math.trunc(m);
    return 1;
  }

  /**
   * 填充金额网格：1 .. maxMoney；点格子直接进入确认
   * @param {'pay'|'receive'} kind
   */
  function fillAmountGrid(kind) {
    const max = getMaxMoney();
    amountGrid.innerHTML = '';
    amountGrid.className =
      'amount-grid ' + (kind === 'pay' ? 'amount-grid-pay' : 'amount-grid-recv');
    for (let i = 1; i <= max; i += 1) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'amount-cell';
      btn.textContent = String(i);
      btn.dataset.amount = String(i);
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-label', `金额 ${i}`);
      amountGrid.appendChild(btn);
    }
    // 打开时滚回顶部，避免上次滚到中间后新开窗还停在下面
    amountGrid.scrollTop = 0;
    console.log('[ui] 金额网格 1..' + max + ' kind=', kind);
  }

  /**
   * 点中某个金额格子后：关网格 → 开确认
   * @param {number} amount
   */
  function pickAmount(amount) {
    const action = pendingAmountAction;
    if (!action) {
      closeAmountPicker();
      return;
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      alert('请选择有效的正整数金额');
      return;
    }
    const message = action.buildConfirmMessage(amount);
    const kind = action.kind;
    const targetId = action.targetId;
    console.log('[ui] 金额已选', amount, '→ 进入确认');
    closeAmountPicker();
    requestTransfer(kind, targetId, amount, message);
  }

  /**
   * @param {number} ts
   * @returns {string}
   */
  function formatTime(ts) {
    const d = new Date(ts);
    const pad = (x) => String(x).padStart(2, '0');
    return (
      `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    );
  }

  /**
   * 打开金额选择弹窗；选完后进入确认弹窗
   * @param {object} opts
   * @param {string} opts.title
   * @param {string} opts.hint
   * @param {'pay'|'receive'} opts.kind
   * @param {string} opts.targetId
   * @param {(amount: number) => string} opts.buildConfirmMessage
   */
  function openAmountPicker(opts) {
    pendingAmountAction = {
      kind: opts.kind,
      targetId: opts.targetId,
      buildConfirmMessage: opts.buildConfirmMessage,
    };
    amountTitle.textContent = opts.title;
    amountHint.textContent = opts.hint;
    fillAmountGrid(opts.kind);
    amountOverlay.hidden = false;
    console.log('[ui] 打开金额选择', opts.kind, opts.targetId);
  }

  function closeAmountPicker() {
    amountOverlay.hidden = true;
    pendingAmountAction = null;
  }

  /**
   * @param {string} message
   * @param {() => void} onOk
   */
  function openConfirm(message, onOk) {
    confirmMessage.textContent = message;
    pendingConfirm = onOk;
    overlay.hidden = false;
  }

  function closeConfirm() {
    overlay.hidden = true;
    pendingConfirm = null;
  }

  /**
   * @param {object} next
   */
  function render(next) {
    state = next;
    if (!state || !state.me) {
      return;
    }
    showView('main');
    meName.textContent = state.me.nickname;
    meBalance.textContent = formatMoney(state.me.balance);
    meBalance.classList.toggle('negative', state.me.balance < 0);

    // 若金额弹窗正开着，同步刷新可选范围（余额变化时）
    if (!amountOverlay.hidden && pendingAmountAction) {
      const scrollTop = amountGrid.scrollTop;
      fillAmountGrid(pendingAmountAction.kind);
      amountGrid.scrollTop = scrollTop;
    }

    // 自己排第一，其余按原顺序
    const users = state.users || [];
    usersTitle.textContent = `所有玩家（${users.length}）`;
    const meUser = users.find((u) => u.id === state.me.id);
    const others = users.filter((u) => u.id !== state.me.id);
    /** @type {typeof users} */
    const ordered = meUser ? [meUser, ...others] : others;

    userList.innerHTML = '';
    if (ordered.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = '还没有玩家…';
      userList.appendChild(empty);
    } else {
      for (const u of ordered) {
        const isSelf = u.id === state.me.id;
        userList.appendChild(buildUserRow(u, isSelf));
      }
    }

    historyList.innerHTML = '';
    const history = state.history || [];
    if (history.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = '暂无流水';
      historyList.appendChild(empty);
    } else {
      for (const h of history) {
        historyList.appendChild(buildHistoryRow(h));
      }
    }
  }

  /**
   * @param {{ id: string, nickname: string, balance: number, online: boolean }} u
   * @param {boolean} [isSelf]
   * @returns {HTMLLIElement}
   */
  function buildUserRow(u, isSelf) {
    const li = document.createElement('li');
    li.className = 'user-row' + (isSelf ? ' user-row-self' : '');
    li.dataset.userId = u.id;

    const info = document.createElement('div');
    info.className = 'user-info';
    const nameEl = document.createElement('span');
    nameEl.className = 'user-name';
    nameEl.textContent = isSelf ? `${u.nickname}（我）` : u.nickname;
    const status = document.createElement('span');
    status.className = u.online ? 'status online' : 'status offline';
    status.textContent = u.online ? '在线' : '离线';
    const bal = document.createElement('span');
    bal.className = 'user-balance' + (u.balance < 0 ? ' negative' : '');
    bal.textContent = formatMoney(u.balance);
    info.appendChild(nameEl);
    info.appendChild(status);
    info.appendChild(bal);
    li.appendChild(info);

    // 自己不能向自己收付款，不显示操作区
    if (isSelf) {
      return li;
    }

    const actions = document.createElement('div');
    actions.className = 'user-actions';

    const payBtn = document.createElement('button');
    payBtn.type = 'button';
    payBtn.className = 'btn btn-pay';
    setActionButtonContent(payBtn, 'pay', '付款');
    payBtn.addEventListener('click', () => {
      // 先选金额，再弹确认
      openAmountPicker({
        title: '选择付款金额',
        hint: `向「${u.nickname}」付款`,
        kind: 'pay',
        targetId: u.id,
        buildConfirmMessage: (amount) =>
          `向「${u.nickname}」付款 ${formatMoney(amount)}？`,
      });
    });

    const recvBtn = document.createElement('button');
    recvBtn.type = 'button';
    recvBtn.className = 'btn btn-recv';
    setActionButtonContent(recvBtn, 'receive', '收款');
    recvBtn.addEventListener('click', () => {
      openAmountPicker({
        title: '选择收款金额',
        hint: `向「${u.nickname}」收款`,
        kind: 'receive',
        targetId: u.id,
        buildConfirmMessage: (amount) =>
          `向「${u.nickname}」收款 ${formatMoney(amount)}？（将直接从其钱包扣除）`,
      });
    });

    actions.appendChild(payBtn);
    actions.appendChild(recvBtn);
    li.appendChild(actions);
    return li;
  }

  /**
   * @param {object} h
   * @returns {HTMLLIElement}
   */
  function buildHistoryRow(h) {
    const li = document.createElement('li');
    li.className = 'history-row';
    const allNote = h.note === 'all' ? '（全员）' : '';
    let text = '';
    if (h.type === 'pay') {
      text = `${h.fromNickname} 付给 ${h.toNickname} ${formatMoney(h.amount)}${allNote}`;
    } else {
      text = `${h.toNickname} 向 ${h.fromNickname} 收款 ${formatMoney(h.amount)}${allNote}`;
    }
    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = formatTime(h.ts);
    const body = document.createElement('span');
    body.className = 'history-body';
    body.textContent = text;
    li.appendChild(time);
    li.appendChild(body);
    return li;
  }

  /**
   * @param {'pay'|'receive'} kind
   * @param {string} targetId
   * @param {number} amount
   * @param {string} message
   */
  function requestTransfer(kind, targetId, amount, message) {
    if (!Number.isInteger(amount) || amount <= 0) {
      alert('请选择有效的正整数金额');
      return;
    }
    openConfirm(message, () => {
      const event = kind === 'pay' ? 'transfer:pay' : 'transfer:receive';
      console.log('[ui] 发起转账', event, { targetId, amount });
      socket.emit(event, { targetId, amount }, (ack) => {
        if (!ack || !ack.ok) {
          console.warn('[ui] 转账失败:', ack && ack.reason);
          alert((ack && ack.reason) || '操作失败');
          return;
        }
        console.log('[ui] 转账成功（本机服务器将语音播报）');
      });
    });
  }

  /**
   * @param {string} nickname
   */
  function doJoin(nickname) {
    joinError.hidden = true;
    console.log('[ui] player:join', nickname);
    socket.emit('player:join', { nickname }, (ack) => {
      if (!ack || !ack.ok) {
        joinError.textContent = (ack && ack.reason) || '加入失败';
        joinError.hidden = false;
        showView('join');
        return;
      }
      try {
        localStorage.setItem(STORAGE_KEY, nickname.trim());
      } catch (err) {
        console.warn('[ui] localStorage 写入失败:', err);
      }
      console.log('[ui] join 成功 userId=', ack.userId);
    });
  }

  // #region 事件绑定

  joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    doJoin(nicknameInput.value);
  });

  btnChangeName.addEventListener('click', () => {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (_) {
      /* ignore */
    }
    socket.disconnect();
    socket.connect();
    nicknameInput.value = '';
    showView('join');
    state = null;
  });

  btnPayAll.addEventListener('click', () => {
    if (!state || !state.me) return;
    const others = (state.users || []).filter((u) => u.id !== state.me.id);
    const n = others.length;
    if (n === 0) {
      alert('没有其他用户');
      return;
    }
    openAmountPicker({
      title: '选择付款金额',
      hint: `向所有人付款（共 ${n} 人，金额为每人一份）`,
      kind: 'pay',
      targetId: 'all',
      buildConfirmMessage: (amount) => {
        const total = amount * n;
        return `向所有人付款：每人 ${formatMoney(amount)} × ${n} 人 = 总额 ${formatMoney(total)}？`;
      },
    });
  });

  btnRecvAll.addEventListener('click', () => {
    if (!state || !state.me) return;
    const others = (state.users || []).filter((u) => u.id !== state.me.id);
    const n = others.length;
    if (n === 0) {
      alert('没有其他用户');
      return;
    }
    openAmountPicker({
      title: '选择收款金额',
      hint: `向所有人收款（共 ${n} 人，金额为每人一份）`,
      kind: 'receive',
      targetId: 'all',
      buildConfirmMessage: (amount) => {
        const total = amount * n;
        return `向所有人收款：每人 ${formatMoney(amount)} × ${n} 人 = 总额 ${formatMoney(total)}？（将直接扣除各方钱包）`;
      },
    });
  });

  // 金额网格：点数字即进入确认（事件委托）
  amountGrid.addEventListener('click', (e) => {
    const target = /** @type {HTMLElement} */ (e.target);
    const cell = target.closest('.amount-cell');
    if (!cell || !amountGrid.contains(cell)) return;
    const amount = Number(/** @type {HTMLElement} */ (cell).dataset.amount);
    pickAmount(amount);
  });

  amountCancel.addEventListener('click', () => {
    console.log('[ui] 取消金额选择');
    closeAmountPicker();
  });

  amountOverlay.addEventListener('click', (e) => {
    if (e.target === amountOverlay) closeAmountPicker();
  });

  confirmOk.addEventListener('click', () => {
    const fn = pendingConfirm;
    closeConfirm();
    if (fn) fn();
  });

  confirmCancel.addEventListener('click', () => {
    closeConfirm();
  });

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeConfirm();
  });

  // #endregion

  // #region Socket

  socket.on('connect', () => {
    console.log('[ui] socket 已连接', socket.id);
    let saved = '';
    try {
      saved = localStorage.getItem(STORAGE_KEY) || '';
    } catch (_) {
      saved = '';
    }
    if (saved) {
      nicknameInput.value = saved;
      doJoin(saved);
    }
  });

  socket.on('disconnect', (reason) => {
    console.log('[ui] socket 断开', reason);
  });

  socket.on('state:update', (payload) => {
    console.log('[ui] state:update', payload);
    if (payload && payload.me) {
      render(payload);
    }
  });

  socket.on('player:kicked', (payload) => {
    console.warn('[ui] 被踢:', payload);
    alert((payload && payload.reason) || '同昵称在其他设备登录');
    try {
      // 保留昵称，便于手动再进；不自动清 localStorage
    } catch (_) {
      /* ignore */
    }
    showView('join');
  });

  // #endregion
})();
