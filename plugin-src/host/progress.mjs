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

/** 卡片里最多展示几条最近步骤（太长的历史对「看进度」没帮助）。 */
const MAX_STEPS = 6;

/** 卡片标题里原问题的截断长度。 */
const MAX_QUESTION_CHARS = 40;

/**
 * 卡片状态文案：同一张卡片原地刷新只换这几处。
 * icon+short 出现在标题与页脚，foot 是终态说明。
 */
const HEADER_LABELS = Object.freeze({
  start: { icon: '⟳', short: '处理中', bgcolor: '3873FA', color: '3873FA' },
  running: { icon: '⟳', short: '处理中', bgcolor: '3873FA', color: '3873FA' },
  finished: { icon: '✅', short: '已完成', bgcolor: '2E9E5B', color: '2E9E5B' },
  failed: { icon: '⚠️', short: '执行出错', bgcolor: 'D93025', color: 'D93025' },
  cancelled: { icon: '⛔', short: '已中止', bgcolor: '5F6368', color: '5F6368' },
  timeout: { icon: '⏱️', short: '已超时', bgcolor: 'E8710A', color: 'E8710A' },
});

/** 每个步骤的状态标记：有结果=完成，无结果=进行中。 */
function statusMark(step) {
  if (!step?.result) return '·';
  return step.error ? '✗' : '✓';
}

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

/** 截断到指定长度，超出用省略号。 */
function clip(text, max) {
  const value = cleanText(text);
  if (!value) return '';
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** 把原问题压成一行短标题：去换行、截断。 */
function clipQuestion(question) {
  const flat = cleanText(question).replace(/\s+/g, ' ');
  if (!flat) return '';
  return flat.length <= MAX_QUESTION_CHARS ? flat : `${flat.slice(0, MAX_QUESTION_CHARS - 1)}…`;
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
 * 工具名 → 中文动作，让步骤读起来像人话。
 * 未收录的工具直接用原名。
 */
const TOOL_LABELS = new Map([
  ['bash', '执行命令'],
  ['shell', '执行命令'],
  ['read', '读取文件'],
  ['write', '写入文件'],
  ['edit', '修改文件'],
  ['glob', '查找文件'],
  ['grep', '搜索内容'],
  ['web_fetch', '抓取网页'],
  ['web_search', '联网搜索'],
  ['task', '子任务'],
  ['subagent', '子任务'],
  ['todo_write', '更新任务清单'],
  ['present', '整理产物'],
  ['ask_user_question', '等待你确认'],
  ['job_output', '查看后台任务'],
  ['job_list', '列出后台任务'],
  ['job_kill', '停止后台任务'],
  ['ssh_exec', '远程执行'],
  ['web_search', '联网搜索'],
  ['skill', '加载技能'],
  ['subagent', '委派子任务'],
  ['subagent_fork', '委派子任务'],
]);

/** 把工具名翻成中文动作。 */
export function toolLabel(name) {
  const key = cleanText(name);
  if (!key) return '工具';
  return TOOL_LABELS.get(key) ?? key;
}

/**
 * 把一次进度事件归一成「人话」步骤。
 * 输出形如：
 *   { type: 'step', text: '执行命令 · npm test', done: false }
 * @param {{ type: string, name?: string, detail?: string, text?: string, error?: boolean }} update
 * @param {string} phase
 * @returns {{ type: string, text: string, done: boolean } | null}
 */
export function describeUpdate(update, phase = '') {
  const type = cleanText(update?.type);
  const name = cleanText(update?.name);
  const detail = cleanText(update?.detail);
  const text = cleanText(update?.text);

  if (type === 'tool' && name) {
    const label = toolLabel(name);
    return { type: 'step', text: detail ? `${label} · ${detail}` : label, done: false };
  }
  if (type === 'tool-done') {
    // 结果摘要单独返回：调用方会把它补到上一条步骤后面。
    return { type: 'result', text: detail || (update?.error ? '失败' : '完成'), done: true };
  }
  if (type === 'phase' && (phase || text)) {
    return { type: 'step', text: phase || text, done: false };
  }
  if (type === 'text' && text) {
    return { type: 'note', text, done: false };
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
  #sendCard;
  #editCard;
  #question;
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
  /** 步骤列表：[{ text, result }]，result 为工具产出摘要。 */
  #steps = [];
  #pending = null;
  #timer = null;
  #flushing = null;
  #closed = false;
  #lostEdit = false;
  /** 是否已经把卡片发出去过（首条）。 */
  #sentOnce = false;
  /** 一旦确认无法原地刷新就整体静默，避免连续发新消息刷屏。 */
  #suppressed = false;
  /** 是否用交互式卡片（发送失败会自动降级为纯文本）。 */
  #cardMode = false;

  constructor({
    target,
    send,
    edit = null,
    sendCard = null,
    editCard = null,
    question = '',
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
    this.#sendCard = typeof sendCard === 'function' ? sendCard : null;
    this.#editCard = typeof editCard === 'function' ? editCard : null;
    this.#question = cleanText(question);
    this.#cardMode = Boolean(this.#sendCard) && Boolean(this.#editCard);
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
    const canEdit = this.#cardMode ? Boolean(this.#editCard) : Boolean(this.#edit);
    return Boolean(this.#messageId) && canEdit && !this.#lostEdit;
  }

  /**
   * 渲染进度卡片。样式对齐常见的「AI 任务卡」：
   *
   *   ⟳ 处理中 AI 任务：<原问题> · 12s
   *   ────────────────────────────
   *   · 执行命令 · npm test → 24 行输出
   *   · 读取文件 · report.md → 完成
   *   → 正在思考下一步…
   *   ────────────────────────────
   *   ⟳ 处理中 任务执行中，稍候自动刷新此卡片
   *
   * @param {'start'|'running'|'finished'|'failed'|'cancelled'|'timeout'} state
   * @returns {{ card: object, text: string }} 卡片结构与纯文本降级形态
   */
  render(state = 'running') {
    const elapsed = formatDuration(this.#now() - this.#startedAt);
    const head = HEADER_LABELS[state] ?? HEADER_LABELS.running;
    const question = clipQuestion(this.#question);
    const running = state === 'running' || state === 'start';
    const title = `${head.icon} ${head.short} · 已用时 ${elapsed}`;

    // 只展示最近若干步；太长的历史对「看进度」没有帮助。
    const steps = this.#steps.slice(-MAX_STEPS);
    const omitted = Math.max(0, this.#steps.length - steps.length);
    const lines = [];
    if (omitted > 0) lines.push(`（前面还有 ${omitted} 步）`);
    for (const step of steps) {
      const mark = statusMark(step);
      lines.push(step.result ? `${mark} ${step.text}　→ ${step.result}` : `${mark} ${step.text}`);
    }
    if (running) lines.push('');
    if (running) lines.push('⏳ 正在思考下一步…');

    // 头部彩色条：把「这是什么任务」放在最显眼的位置。
    const cardHead = {
      text: question ? `AI 任务 · ${question}` : 'AI 任务',
      bgcolor: head.bgcolor,
      tcolor: 'FFFFFF',
    };

    const card = {
      head: cardHead,
      body: {
        title,
        content: lines.join('\n').trim(),
      },
      footer: [],
      summary: `${head.short} · ${elapsed}`,
    };
    if (running) {
      // 运行中：明确告诉用户会自动刷新，并提示可中止。
      card.footer.push({ text: '🔄 任务执行中，卡片会自动刷新', color: '888888' });
      if (this.#onCancel) card.footer.push({ text: '发送 /stop 可中止', color: '888888' });
    } else {
      card.footer.push({ text: `总用时 ${elapsed}`, color: head.color });
    }

    // 纯文本降级形态（不支持卡片时使用）。
    const text = [
      `${head.icon} ${head.short} AI 任务${question ? `：${question}` : ''}`,
      card.body.content,
      `已用时 ${elapsed}`,
    ].filter(Boolean).join('\n');
    return { card, text };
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
    if (described.type === 'result') {
      // 结果摘要补到最近一次未收尾的步骤上，形成「· 执行命令 · npm test → 24 行输出」。
      const last = this.#steps.at(-1);
      if (last && !last.result) {
        last.result = clip(described.text, 30);
        last.error = update?.error === true;
      }
    } else if (described.type === 'note') {
      // 模型的中间文字并入最近一步，避免卡片被长段落撑爆。
      const last = this.#steps.at(-1);
      const note = cleanText(described.text);
      if (last && note) last.result = last.result || clip(note, 36);
    } else {
      const label = cleanText(described.text);
      if (label && this.#steps.at(-1)?.text !== label) this.#steps.push({ text: label, result: '' });
    }
    if (this.#steps.length > 200) this.#steps = this.#steps.slice(-200);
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
    const rendered = this.render('running');
    if (rendered.text === this.#lastRendered) return;
    this.#flushing = this.#write(rendered).finally(() => {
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
  async #write(rendered) {
    const text = typeof rendered === 'string' ? rendered : rendered.text;
    this.#lastRendered = text;
    this.#lastSentAt = this.#now();
    if (this.#onCancel) this.#onCancel(text);

    // 优先用交互式卡片（更好看），没有卡片能力时退回纯文本。
    const useCard = this.#cardMode;

    if (this.#sentOnce) {
      if (!this.editable) {
        // 已经发过卡但改不了：直接静默，避免刷屏。
        this.#suppressed = true;
        return;
      }
      try {
        if (useCard && this.#editCard) {
          await this.#editCard(this.#target, this.#messageId, rendered.card);
        } else {
          await this.#edit(this.#target, this.#messageId, text);
        }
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
      const sent = useCard && this.#sendCard
        ? await this.#sendCard(this.#target, rendered.card)
        : await this.#send(this.#target, text);
      this.#sentOnce = true;
      const messageId = extractMessageId(sent);
      if (messageId) this.#messageId = messageId;
      else this.#suppressed = true; // 拿不到 id 就无法原地刷新，干脆不播报
    } catch (error) {
      // 卡片发送失败：退一次纯文本再试，仍失败则静默。
      try {
        if (useCard) {
          const sent = await this.#send(this.#target, text);
          this.#sentOnce = true;
          const messageId = extractMessageId(sent);
          if (messageId) this.#messageId = messageId;
          else this.#suppressed = true;
          this.#cardMode = false;
          return;
        }
      } catch {
        // 落到下面的静默分支
      }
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
    const rendered = this.render(state);
    if (rendered.text === this.#lastRendered) return;
    await this.#write(rendered);
  }
}
