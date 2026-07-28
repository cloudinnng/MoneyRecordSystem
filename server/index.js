/**
 * 麻将记账服务器入口
 * - Express 静态托管 + Socket.IO
 * - 本机仅作服务器，终端打印局域网 URL 与二维码
 */

const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const qrcode = require('qrcode-terminal');
const { MoneyStore } = require('./store');
const tts = require('./tts');

const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const STATE_PATH = path.join(ROOT, 'data', 'state.json');

/**
 * @returns {{ port: number, defaultBalance: number }}
 */
function loadConfig() {
  /** @type {{ port: number, defaultBalance: number }} */
  const defaults = { port: 3000, defaultBalance: 1000 };
  try {
    if (!fs.existsSync(CONFIG_PATH)) {
      console.log('[config] 未找到 config.json，使用默认配置');
      return defaults;
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    const port = Number(raw.port);
    const defaultBalance = Number(raw.defaultBalance);
    return {
      port: Number.isFinite(port) && port > 0 ? port : defaults.port,
      defaultBalance: Number.isFinite(defaultBalance)
        ? defaultBalance
        : defaults.defaultBalance,
    };
  } catch (err) {
    console.error('[config] 读取失败，使用默认配置:', err);
    return defaults;
  }
}

const config = loadConfig();
const PORT = Number(process.env.PORT) || config.port;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
});

const store = new MoneyStore({
  defaultBalance: config.defaultBalance,
  statePath: STATE_PATH,
});

app.use(express.static(path.join(ROOT, 'public')));

/**
 * @param {string} ip
 * @returns {boolean}
 */
function isLikelyLanIp(ip) {
  if (ip.startsWith('198.18.') || ip.startsWith('198.19.')) return false;
  return (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
}

/**
 * @returns {string[]}
 */
function getLanIPv4List() {
  const nets = os.networkInterfaces();
  /** @type {string[]} */
  const preferred = [];
  /** @type {string[]} */
  const fallback = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const family = net.family;
      const isV4 = family === 'IPv4' || family === 4;
      if (isV4 && !net.internal) {
        if (isLikelyLanIp(net.address)) preferred.push(net.address);
        else fallback.push(net.address);
      }
    }
  }
  return preferred.length > 0 ? preferred : fallback;
}

/**
 * 向所有已连接客户端广播最新状态（每人带自己的 me）
 */
function broadcastState() {
  for (const sock of io.sockets.sockets.values()) {
    const user = store.findBySocketId(sock.id);
    const viewerId = user ? user.id : null;
    sock.emit('state:update', store.serializeState(viewerId));
  }
  console.log('[server] 已广播 state:update');
}

io.on('connection', (socket) => {
  console.log(`[server] 连接 socket=${socket.id}`);

  socket.on('player:join', (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    try {
      const nickname =
        payload && typeof payload === 'object' ? payload.nickname : payload;
      const result = store.joinByNickname(socket.id, nickname);
      if (!result.ok) {
        console.log(`[server] join 失败: ${result.reason}`);
        respond({ ok: false, reason: result.reason });
        return;
      }
      if (result.kickedSocketId) {
        const old = io.sockets.sockets.get(result.kickedSocketId);
        if (old) {
          old.emit('player:kicked', { reason: '同昵称在其他设备登录' });
          old.disconnect(true);
        }
      }
      console.log(
        `[server] join 成功「${result.user.nickname}」id=${result.user.id}`
      );
      respond({ ok: true, userId: result.user.id });
      broadcastState();
    } catch (err) {
      console.error('[server] player:join 异常:', err);
      respond({ ok: false, reason: '服务器错误' });
    }
  });

  socket.on('transfer:pay', (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    try {
      const actor = store.findBySocketId(socket.id);
      if (!actor) {
        respond({ ok: false, reason: '请先加入' });
        return;
      }
      const targetId = payload && payload.targetId;
      const amount = payload && payload.amount;
      console.log(
        `[server] transfer:pay actor=${actor.nickname} target=${targetId} amount=${amount}`
      );
      const result =
        targetId === 'all'
          ? store.payAll(actor.id, amount)
          : store.pay(actor.id, targetId, amount);
      if (!result.ok) {
        respond({ ok: false, reason: result.reason });
        return;
      }
      // 仅本机播报：谁付款给谁多少钱
      tts.announceTransfers(result.entries, (id) => {
        const u = store.getUser(id);
        return (u && u.nickname) || '?';
      });
      respond({ ok: true });
      broadcastState();
    } catch (err) {
      console.error('[server] transfer:pay 异常:', err);
      respond({ ok: false, reason: '服务器错误' });
    }
  });

  socket.on('transfer:receive', (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    try {
      const actor = store.findBySocketId(socket.id);
      if (!actor) {
        respond({ ok: false, reason: '请先加入' });
        return;
      }
      const targetId = payload && payload.targetId;
      const amount = payload && payload.amount;
      console.log(
        `[server] transfer:receive actor=${actor.nickname} target=${targetId} amount=${amount}`
      );
      const result =
        targetId === 'all'
          ? store.receiveAll(actor.id, amount)
          : store.receive(actor.id, targetId, amount);
      if (!result.ok) {
        respond({ ok: false, reason: result.reason });
        return;
      }
      tts.announceTransfers(result.entries, (id) => {
        const u = store.getUser(id);
        return (u && u.nickname) || '?';
      });
      respond({ ok: true });
      broadcastState();
    } catch (err) {
      console.error('[server] transfer:receive 异常:', err);
      respond({ ok: false, reason: '服务器错误' });
    }
  });

  socket.on('disconnect', (reason) => {
    console.log(`[server] 断开 socket=${socket.id} reason=${reason}`);
    store.detachSocket(socket.id);
    broadcastState();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLanIPv4List();
  console.log('');
  console.log('=== 麻将记账系统已启动 ===');
  console.log(`本机: http://127.0.0.1:${PORT}`);
  console.log(`默认余额: ${config.defaultBalance}`);
  if (ips.length === 0) {
    console.log('未检测到局域网 IP，请手动确认本机地址');
  } else {
    for (const ip of ips) {
      const url = `http://${ip}:${PORT}`;
      console.log(`局域网: ${url}`);
      console.log('扫码进入:');
      qrcode.generate(url, { small: true });
    }
  }
  console.log('');
  // 预热语音引擎，避免首笔转账卡顿
  tts.resolveVoice().then(() => {
    console.log('[tts] 本机语音播报已就绪（仅服务器机器播放）');
  });
});
