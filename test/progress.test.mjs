import assert from 'node:assert/strict';
import test from 'node:test';

import {
  describeUpdate,
  formatDuration,
  toolLabel,
  TuituiProgressReporter,
} from '../plugin-src/host/progress.mjs';
import { TuituiHarnessBridge } from '../plugin-src/host/bridge.mjs';
import { normalizeSecurity } from '../plugin-src/host/policy.mjs';

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** 可注入时钟与定时器的进度播报测试夹具。 */
function makeReporter(overrides = {}) {
  let clock = 1_000_000;
  const sends = [];
  const edits = [];
  let nextId = 0;
  // 受控定时器：不依赖真实时间，手动 tick 推进节流。
  const timers = [];
  const reporter = new TuituiProgressReporter({
    target: { kind: 'account', account: 'alice' },
    send: async (_target, text) => {
      sends.push(text);
      nextId += 1;
      return { msgid: `msg-${nextId}` };
    },
    edit: async (_target, messageId, text) => {
      edits.push({ messageId, text });
      return { errcode: 0 };
    },
    intervalMs: 5_000,
    now: () => clock,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (handle) => {
      if (handle) handle.cancelled = true;
    },
    logger: quietLogger,
    ...overrides,
  });
  return {
    reporter,
    sends,
    edits,
    advance(ms) {
      clock += ms;
    },
    /** 触发所有待执行的节流定时器，并等待其写回完成。 */
    async tick() {
      const due = timers.splice(0, timers.length).filter((entry) => !entry.cancelled);
      for (const entry of due) entry.fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('formatDuration 覆盖秒/分/时', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(45_000), '45s');
  assert.equal(formatDuration(60_000), '1m');
  assert.equal(formatDuration(83_000), '1m23s');
  assert.equal(formatDuration(3_600_000), '1h0m');
});

test('describeUpdate 把工具与阶段事件转成人话', () => {
  assert.deepEqual(describeUpdate({ type: 'tool', name: 'bash', detail: 'npm test' }), {
    type: 'step',
    text: '执行命令 · npm test',
    done: false,
  });
  assert.deepEqual(describeUpdate({ type: 'tool-done', detail: '24 行输出' }), {
    type: 'result',
    text: '24 行输出',
    done: true,
  });
  assert.deepEqual(describeUpdate({ type: 'phase', text: '压缩上下文' }), {
    type: 'step',
    text: '压缩上下文',
    done: false,
  });
  assert.equal(describeUpdate({ type: 'unknown' }), null);
  // 未收录的工具保留原名，不会变成「工具」
  assert.equal(toolLabel('my_custom_tool'), 'my_custom_tool');
});

test('begin 不抢发消息，首次进度事件才发卡', async () => {
  const { reporter, sends } = makeReporter();
  await reporter.begin();
  // 不再先占一条「已接单」消息，避免改不了时留下永远刷不新的卡片。
  assert.equal(sends.length, 0);
  reporter.push({ type: 'tool', name: 'bash' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sends.length, 1);
  assert.match(sends[0], /⟳ 处理中/);
  assert.equal(reporter.editable, true);
});

test('进度刷新是原地更新，不新增消息', async () => {
  const { reporter, sends, edits, advance, tick } = makeReporter();
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'bash' });
  await new Promise((resolve) => setImmediate(resolve));
  reporter.push({ type: 'tool', name: 'read' });
  advance(5_000);
  await tick();
  // 只有首条是 send，之后都是 edit。
  assert.equal(sends.length, 1);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].messageId, 'msg-1');
  assert.match(edits[0].text, /⟳ 处理中/);
  assert.match(edits[0].text, /读取文件/);
});

test('节流：间隔内的多次更新只写回一次', async () => {
  const { reporter, edits, advance, tick } = makeReporter();
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'a' });
  await new Promise((resolve) => setImmediate(resolve));
  const before = edits.length;
  reporter.push({ type: 'tool', name: 'b' });
  reporter.push({ type: 'tool', name: 'c' });
  advance(5_000);
  await tick();
  assert.equal(edits.length, before + 1);
  assert.match(edits.at(-1).text, /c/);
});

test('一张卡片原地刷新：⟳ 处理中 → ✓ 已完成，含执行过程列表', async () => {
  const { reporter, sends, edits, advance, tick } = makeReporter();
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'read' });
  reporter.push({ type: 'tool', name: 'bash' });
  await new Promise((resolve) => setImmediate(resolve));
  advance(5_000);
  await tick();
  const running = edits.at(-1) ?? { messageId: 'msg-1', text: sends.at(-1) };
  assert.match(running.text, /⟳ 处理中 AI 任务/);
  assert.match(running.text, /· 读取文件/);
  assert.match(running.text, /· 执行命令/);

  await reporter.close('finished');
  const done = edits.at(-1);
  // 同一张卡片（同一个 messageId），全程没有发出第二条消息。
  assert.equal(done.messageId, 'msg-1');
  assert.match(done.text, /✅ 已完成 AI 任务/);
  assert.equal(sends.length, 1);
});

test('发送响应是 msgids 数组时也能原地刷新（回归）', async () => {
  const sends = [];
  const edits = [];
  const reporter = new TuituiProgressReporter({
    target: { kind: 'account', account: 'alice' },
    // 推推真实接口可能返回 { msgids: [{ msgid }] } 而不是 { msgid }。
    send: async (_t, text) => {
      sends.push(text);
      return { errcode: 0, msgids: [{ msgid: 'real-1' }] };
    },
    edit: async (_t, messageId, text) => {
      edits.push({ messageId, text });
      return { errcode: 0 };
    },
    intervalMs: 1,
    logger: quietLogger,
  });
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'bash' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reporter.editable, true);
  reporter.push({ type: 'tool', name: 'read' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(edits.at(-1).messageId, 'real-1');
  assert.equal(sends.length, 1);
});

test('卡片模式：标题带原问题，步骤带结果摘要，页脚随状态刷新', async () => {
  const cards = [];
  const edits = [];
  const reporter = new TuituiProgressReporter({
    target: {},
    send: async () => ({}),
    edit: async () => ({}),
    sendCard: async (_t, card) => {
      cards.push(card);
      return { msgid: 'card-1' };
    },
    editCard: async (_t, messageId, card) => {
      edits.push({ messageId, card });
      return { errcode: 0 };
    },
    question: '帮我调研这个项目：https://github.com/deepseek-ai/deepseek-harness',
    intervalMs: 1,
    logger: quietLogger,
  });
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'bash', detail: 'npm test' });
  reporter.push({ type: 'tool-done', detail: '24 行输出' });
  reporter.push({ type: 'tool', name: 'read', detail: 'report.md' });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const running = edits.at(-1)?.card ?? cards.at(-1);
  // 头部彩色条显示任务主题
  assert.match(running.head.text, /AI 任务 · 帮我调研这个项目/);
  assert.match(running.head.bgcolor, /^[0-9A-F]{6}$/);
  // 标题是状态与用时
  assert.match(running.body.title, /⟳ 处理中 · 已用时/);
  // 步骤带完成标记与结果摘要
  assert.match(running.body.content, /✓ 执行命令 · npm test　→ 24 行输出/);
  assert.match(running.body.content, /正在思考下一步/);
  assert.match(running.footer.map((f) => f.text).join(' '), /卡片会自动刷新/);

  await reporter.close('finished');
  const done = edits.at(-1);
  assert.equal(done.messageId, 'card-1');
  assert.match(done.card.body.title, /✅ 已完成/);
  assert.match(done.card.footer[0].text, /总用时/);
  // 只有首条是 sendCard，其余都是原地改写。
  assert.equal(cards.length, 1);
});

test('close 把消息改为终态并停止后续更新', async () => {
  const { reporter, edits } = makeReporter();
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'bash' });
  await new Promise((resolve) => setImmediate(resolve));
  await reporter.close('timeout');
  assert.match(edits.at(-1).text, /已超时/);
  assert.match(edits.at(-1).text, /已用时/);
  const before = edits.length;
  reporter.push({ type: 'tool', name: 'late' });
  await reporter.close('failed');
  assert.equal(edits.length, before);
});

test('没有 edit 能力时整体静默：只发一条，不刷屏', async () => {
  const { reporter, sends, advance, tick } = makeReporter({ edit: null });
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'bash' });
  await new Promise((resolve) => setImmediate(resolve));
  reporter.push({ type: 'tool', name: 'read' });
  advance(5_000);
  await tick();
  await reporter.close('finished');
  // 关键：改不了就闭嘴，绝不连发新消息。
  assert.equal(sends.length, 1);
});

test('edit 失败后整体静默，不再反复重试', async () => {
  let failCount = 0;
  const sends = [];
  const reporter = new TuituiProgressReporter({
    target: {},
    send: async (_t, text) => {
      sends.push(text);
      return { msgid: `m-${sends.length}` };
    },
    edit: async () => {
      failCount += 1;
      throw new Error('message expired');
    },
    intervalMs: 1,
    logger: quietLogger,
  });
  await reporter.begin();
  reporter.push({ type: 'tool', name: 'x' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  reporter.push({ type: 'tool', name: 'y' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  reporter.push({ type: 'tool', name: 'z' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await reporter.close('finished');
  assert.equal(reporter.editable, false);
  // 只发过首条卡片，之后只尝试过改写一次。
  assert.equal(sends.length, 1);
  assert.equal(failCount, 1);
});

// ---- bridge 集成：进度、超时、/stop ----

class FakeState {
  sessions = new Map();
  seen = new Set();

  hasSeen(id) {
    return this.seen.has(id);
  }

  markSeen(id) {
    this.seen.add(id);
  }

  sessionFor(key) {
    return this.sessions.get(key) ?? null;
  }

  setSession(key, id) {
    this.sessions.set(key, id);
  }

  clearSession(key) {
    this.sessions.delete(key);
  }

  clearSessions(keys) {
    for (const key of keys) this.sessions.delete(key);
  }
}

class SlowHarness {
  created = [];
  prompts = [];
  agentPreset = 'standard';
  memberAgentPreset = 'tuitui-member';
  cancels = [];

  constructor({ delayMs = 60_000 } = {}) {
    this.delayMs = delayMs;
  }

  async createSession(preset) {
    const id = `session-${this.created.length + 1}`;
    this.created.push({ id, preset });
    return id;
  }

  async sessionExists() {
    return true;
  }

  async cancel(sessionId) {
    this.cancels.push(sessionId);
    return true;
  }

  ask(sessionId, text, options = {}) {
    this.prompts.push({ sessionId, text });
    options.onUpdate?.({ type: 'tool', name: 'bash' });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve('最终答复'), this.delayMs);
      // 只有超长的占位任务才 unref：否则它会拖住测试进程退出；
      // 短任务必须真实触发，否则测试提前结束。
      if (this.delayMs >= 1_000) timer.unref?.();
      options.onUpdate?.({ type: 'tool-done', name: 'bash' });
      this.abort = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error('cancelled'), { code: 'tuitui-cancelled' }));
      };
    });
  }
}

class RecordingBot {
  sent = [];
  edits = [];
  id = 0;

  async sendText(target, text) {
    this.sent.push({ target, text });
    this.id += 1;
    return { msgid: `mid-${this.id}` };
  }

  async editText(target, messageId, text) {
    this.edits.push({ target, messageId, text });
    return { errcode: 0 };
  }
}

function makeBridge({ harness, security = normalizeSecurity({ adminAccounts: ['alice'] }) } = {}) {
  const bot = new RecordingBot();
  const state = new FakeState();
  const bridge = new TuituiHarnessBridge({
    bot,
    harness,
    state,
    logger: quietLogger,
    getSecurity: () => security,
    workspace: process.cwd(),
    ensureMemberPreset: async () => true,
    progressIntervalMs: 1,
  });
  return { bridge, bot, state, harness };
}

let counter = 0;
function message(overrides = {}) {
  counter += 1;
  return {
    messageId: `bg-${counter}`,
    conversationId: 'cid-1',
    kind: 'direct',
    senderId: 'alice',
    senderUid: 1001,
    senderName: 'Alice',
    senderIsBot: false,
    addressed: true,
    content: '跑个测试',
    replyTarget: { kind: 'account', account: 'alice' },
    ...overrides,
  };
}

test('任务执行期间展示进度，结束后播报完成并发最终答复', async () => {
  const harness = new SlowHarness({ delayMs: 30 });
  const { bridge, bot } = makeBridge({ harness });
  await bridge.accept(message());
  // 首条是进度卡片，最后一条是最终答复。
  assert.match(bot.sent[0].text, /⟳ 处理中/);
  assert.match(bot.sent.at(-1).text, /最终答复/);
  // 收尾是原地改写，不额外发消息。
  assert.ok(bot.edits.some((entry) => /✅ 已完成/.test(entry.text)));
  assert.equal(bot.edits.at(-1).messageId, 'mid-1');
  assert.equal(harness.cancels.length, 0);
});

test('任务超时会取消 Harness 里的一轮并给出可操作提示', async () => {
  const harness = new SlowHarness({ delayMs: 60_000 });
  const bot = new RecordingBot();
  const bridge = new TuituiHarnessBridge({
    bot,
    harness,
    state: new FakeState(),
    logger: quietLogger,
    getSecurity: () => normalizeSecurity({ adminAccounts: ['alice'] }),
    workspace: process.cwd(),
    ensureMemberPreset: async () => true,
    replyTimeoutMs: 40,
    progressIntervalMs: 1,
  });
  // 占位任务本身 unref 了，用一个短 anchor 保证事件循环活到超时触发。
  const anchor = setTimeout(() => {}, 2_000);
  try {
    await bridge.accept(message());
  } finally {
    clearTimeout(anchor);
  }
  const last = bot.edits.at(-1)?.text ?? bot.sent.at(-1).text;
  assert.match(last, /已超时/);
  assert.deepEqual(harness.cancels, ['session-1']);
});

test('/stop 中止正在执行的任务，且只有管理员可用', async () => {
  const harness = new SlowHarness({ delayMs: 60_000 });
  const { bridge, bot } = makeBridge({ harness });
  // 用一个不会被 /stop 吃掉的长任务占住会话队列
  const anchor = setTimeout(() => {}, 5_000);
  const running = bridge.accept(message());
  await new Promise((resolve) => setTimeout(resolve, 10));

  await bridge.accept(message({ content: '/stop', messageId: 'stop-1' }));
  assert.match(bot.sent.at(-1).text, /已请求中止/);

  await running;
  clearTimeout(anchor);
  // 终态写在进度消息上（原地更新），不是新消息。
  assert.match(bot.edits.at(-1).text, /已中止/);
  assert.deepEqual(harness.cancels, ['session-1']);
});

test('成员发送 /stop 被拒绝', async () => {
  const harness = new SlowHarness({ delayMs: 60_000 });
  const { bridge, bot } = makeBridge({
    harness,
    security: normalizeSecurity({ adminAccounts: ['boss'] }),
  });
  const anchor = setTimeout(() => {}, 5_000);
  const running = bridge.accept(message());
  await new Promise((resolve) => setTimeout(resolve, 10));
  await bridge.accept(message({ content: '/stop', messageId: 'stop-member', senderId: 'bob' }));
  assert.match(bot.sent.at(-1).text, /管理员专属/);
  // 成员无权打断：Harness 侧不应收到任何 cancel。
  assert.deepEqual(harness.cancels, []);
  // 收尾：主动结束长任务，别让测试挂住。
  harness.abort?.();
  await running.catch(() => undefined);
  clearTimeout(anchor);
});
