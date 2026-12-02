/**
 * 推推频道里的「任务执行进度」播报。
 *
 * 背景：从推推发起的任务，Harness 往往要跑几十秒到几分钟（调工具、执行
 * 命令、跑测试……）。旧版本只在整轮结束后回一条最终答复，提问的人在
 * 推推里看不到任何中间状态，只能干等，甚至误以为消息没发出去。
 *
 * 做法：把 `harness.ask()` 中途产生的事件（工具开始/结束、阶段变化）
 * 汇成一条「进度消息」，按节流间隔**原地更新**（SDK `modifyText`，
 * `withoutPush: true` 静默刷新，不刷屏、不弹通知）；任务结束后这条
 * 消息被最终答复替换；超时/出错时改写成可读的终态说明。
 *
 * 一条进度消息的生命周期：
 *   begin()  -> 发送「⏳ 已开始处理…」
 *   update() -> 节流地改写为「⏳ 执行中 · 已用时 1m23s · 最近：…」
 *   finish()/fail() - 改写为终态（或由调用方发最终答复后收尾）
 */

/** 默认节流间隔：两次进度刷新之间的最小间隔。 */
export const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;

/** 进度消息里最多保留几条最近的工具记录。 */
const MAX_TOOL_ENTRIES = 3;

/**
 * 卡片首行文案：同一张卡片原地刷新时只换这一行，
 * 视觉上对应飞书任务进度卡的 ⟳ 处理中 → ✓ 完成。
 */
const HEADER_LABELS = Object.freeze({
  start: '⟳ 已接单，正在处理',
  running: '⟳ 处理中',
  finished: '✓ 已完成',
  failed: '⚠️ 执行出错',
  cancelled: '⛔ 已中止',
  timeout: '⏱️ 已超时',
});

function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 从发送响应里取消息 id。
 * 推推接口可能返回 `msgid`，也可能返回 `msgids: [{ msgid }]`；
 * 两种都认，否则进度卡就拿不到 id，只能退化成刷屏发新消息。
 */
function extractMessageId(sent) {
  const direct = cleanText(sent?.messageId ?? sent?.msgid ?? '');
  if (direct) return direct;
  const list = sent?.msgids;
  if (Array.isArray(list) && list.length > 0) {
    return cleanText(list[0]?.msgid ?? list[0]?.messageId ?? '');
  }
  return '';
}

/** 把毫秒格式化成「1m23s」「45s」这样的短时长。 */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1_000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

/**
 * 把一次进度事件归一成「人话」。
 * @param {{ type: string, name?: string, text?: string }} update - tracker 产出的更新。
 * @param {string} phase - 当前阶段（阶段事件用）。
 * @returns {{ label: string, detail: string } | null}
 */
export function describeUpdate(update, phase = '') {
  const type = cleanText(update?.type);
  const name = cleanText(update?.name);
  const text = cleanText(update?.text);
  if (type === 'tool' && name) {
    return { label: `调用工具 ${name}`, detail: name };
  }
  if (type === 'phase' && (phase || text)) {
    return { label: `阶段：${phase || text}`, detail: phase || text };
  }
  if (type === 'tool-done' && (name || text)) {
    return { label: name ? `${name} 执行完成` : text, detail: name || text };
  }
  if (type === 'text' && text) {
    // 模型中间产出的文字：截断后作为「最近动态」。
    return { label: '正在整理结果', detail: text.slice(0, 80) };
  }
  return null;
}

/**
 * 一条「进度消息」的渲染与节流更新器。
 *
 * 通过注入的 `send`/`edit` 与实际 IM 解耦，便于单测：
 * - `send(target, text)` → 返回 `{ messageId }`（拿不到 id 时为空）
 * - `edit(target, messageId, text)` → 原地改写
 *
 * 没有 `messageId` 或没有 `edit` 能力时，自动退化为「只在节流间隔
 * 发新消息」，保证功能在精简实现下仍然可用。
 */
export class TuituiProgressReporter {
  #target;
  #send;
  #edit;
  #intervalMs;
  #now;
  #setTimer;
  #clearTimer;
  #logger;
  #onCancel;

  #messageId = null;
  #startedAt = 0;
  #lastSentAt = 0;
  #lastRendered = '';
  #entries = [];
  #pending = null;
  #timer = null;
  #flushing = null;
  #closed = false;
  #lostEdit = false;
  /** 是否已经把卡片发出去过（首条）。 */
  #sentOnce = false;
  /** 一旦确认无法原地刷新就整体静默，避免连续发新消息刷屏。 */
  #suppressed = false;

  constructor({
    target,
    send,
    edit = null,
    intervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (handle) => clearTimeout(handle),
    logger = console,
    onCancel = null,
  }) {
    if (typeof send !== 'function') throw new TypeError('progress reporter requires send()');
    this.#target = target;
    this.#send = send;
    this.#edit = typeof edit === 'function' ? edit : null;
    this.#intervalMs = Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : DEFAULT_PROGRESS_INTERVAL_MS;
    this.#now = now;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#logger = logger;
    this.#onCancel = typeof onCancel === 'function' ? onCancel : null;
  }

  /** 是否支持原地更新（不支持的实现会改为发新消息）。 */
  get editable() {
    return Boolean(this.#messageId) && Boolean(this.#edit) && !this.#lostEdit;
  }

  /**
   * 渲染进度卡片：标题行（状态 + 用时）+「执行过程」步骤列表。
   * 状态在所有阶段复用同一行，因此整张卡片可以稳定地原地刷新：
   *   ⟳ 处理中  →  ✓ 已完成 / ⚠️ 出错 / ⛔ 已中止 / ⏱️ 超时
   * @param {'start'|'running'|'finished'|'failed'|'cancelled'|'timeout'} state
   */
  render(state = 'running') {
    const elapsed = formatDuration(this.#now() - this.#startedAt);
    const header = HEADER_LABELS[state] ?? HEADER_LABELS.running;
    const time = state === 'start' || state === 'running' || state === 'timeout'
      ? `已用时 ${elapsed}`
      : `总用时 ${elapsed}`;
    const lines = [`${header}　${time}`];

    // 「执行过程」：最近的关键步骤，最新的排在最下面；超过上限时标注省略数。
    const steps = this.#entries.slice(-MAX_TOOL_ENTRIES);
    const omitted = Math.max(0, this.#entries.length - steps.length);
    if (steps.length > 0) {
      lines.push('执行过程：');
      if (omitted > 0) lines.push(`- …前面还有 ${omitted} 步`);
      for (const step of steps) lines.push(`- ${step}`);
    }

    if (state === 'running' && this.#onCancel) {
      lines.push('');
      lines.push('回复 /stop 可中止本次任务');
    }
    if (state === 'cancelled') lines.push('发送新消息即可继续。');
    if (state === 'timeout') lines.push('可以把任务拆小一点再试。');
    return lines.join('\n');
  }

  /**
   * 开始计时，但**不立即发消息**：真正的第一张卡片由第一次进度事件触发。
   * 这样如果平台不支持原地改写，我们不会先占一条永远刷不新的消息。
   */
  async begin() {
    this.#startedAt = this.#now();
    this.#lastSentAt = 0;
    this.#closed = false;
    return this;
  }

  /**
   * 记录一条进度更新；受节流控制，必要时排队在间隔末刷新。
   * 第一次更新会立刻发卡（不节流），后续更新原地改写。
   * @param {object} update - tracker 的更新（{ type, name?, text? }）。
   * @param {string} [phase] - 显式阶段文案。
   */
  push(update, phase = '') {
    if (this.#closed || this.#suppressed) return;
    const described = describeUpdate(update, phase);
    if (!described) return;
    const label = cleanText(described.label);
    if (label && this.#entries.at(-1) !== label) this.#entries.push(label);
    if (this.#entries.length > 50) this.#entries = this.#entries.slice(-50);
    // 首张卡片立刻发，让用户马上有反馈；之后按节流刷新。
    if (!this.#sentOnce) {
      this.#pending = true;
      void this.#flush();
      return;
    }
    this.#schedule();
  }

  #schedule() {
    if (this.#closed) return;
    this.#pending = true;
    if (this.#timer !== null) return;
    const wait = Math.max(0, this.#lastSentAt + this.#intervalMs - this.#now());
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      void this.#flush();
    }, wait);
    this.#timer?.unref?.();
  }

  async #flush() {
    if (this.#closed || this.#flushing) return;
    if (!this.#pending) return;
    this.#pending = null;
    // 在真正写回的时刻才渲染：这样节流窗口内累积的所有步骤都会体现出来。
    const text = this.render('running');
    if (text === this.#lastRendered) return;
    this.#flushing = this.#write(text).finally(() => {
      this.#flushing = null;
      // 刷新期间又攒了新状态：继续排程，别丢最后一次。
      if (this.#pending && !this.#closed) this.#schedule();
    });
    await this.#flushing;
  }

  /**
   * 写入一条进度文本。
   *
   * 关键约束：**绝不刷屏**。
   * - 第一条：发送卡片，并记下 msgid；
   * - 之后：只能原地改写；
   * - 一旦发现拿不到 msgid 或改写失败，立刻整体静默（#suppressed），
   *   不再补发任何进度消息——宁可没有进度，也不能连续弹消息。
   */
  async #write(text) {
    this.#lastRendered = text;
    this.#lastSentAt = this.#now();
    if (this.#onCancel) this.#onCancel(text);

    if (this.#sentOnce) {
      if (!this.editable) {
        // 已经发过卡但改不了：直接静默，避免刷屏。
        this.#suppressed = true;
        return;
      }
      try {
        await this.#edit(this.#target, this.#messageId, text);
        return;
      } catch (error) {
        this.#lostEdit = true;
        this.#suppressed = true;
        this.#logger?.debug?.(
          '[dsh-tuitui] progress edit failed; suppressing further progress updates:',
          error?.message ?? error,
        );
        return;
      }
    }

    try {
      const sent = await this.#send(this.#target, text);
      this.#sentOnce = true;
      const messageId = extractMessageId(sent);
      if (messageId) this.#messageId = messageId;
      else this.#suppressed = true; // 拿不到 id 就无法原地刷新，干脆不播报
    } catch (error) {
      this.#sentOnce = true;
      this.#suppressed = true;
      this.#logger?.debug?.('[dsh-tuitui] failed to send the progress message:', error?.message ?? error);
    }
  }

  /**
   * 结束这条进度消息：改为终态文案。
   * 若全程没能发出卡片（或已静默），这里什么都不做——最终答复由调用方发送。
   * @param {'finished'|'failed'|'cancelled'|'timeout'} state
   */
  async close(state = 'finished') {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
    this.#pending = null;
    if (this.#flushing) await this.#flushing.catch(() => undefined);
    // 没发过卡（任务太快）或已决定静默：不补消息。
    if (!this.#sentOnce || this.#suppressed) return;
    const text = this.render(state);
    if (text === this.#lastRendered) return;
    await this.#write(text);
  }
}
