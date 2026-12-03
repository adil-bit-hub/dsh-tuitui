import { randomUUID } from 'node:crypto';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * DSH 0.2.1 起会话事件模型：
 * - 持久事件通过 `session/event` 全局事件流推送（turn/start、user/message、
 *   assistant/message、tool/call、tool/result、turn/end）；
 * - 不再有 `assistant/chunk` 持久事件，实时 token 走 `agent/assistant-stream`。
 * 推推只需要最终答复，所以这里基于持久事件跟踪一轮对话的结束。
 */

/**
 * 会向推推播报「阶段变化」的事件类型 → 人话文案。
 * 其余类型（如逐 token 的流事件）不播报，避免刷屏。
 */
const PHASE_LABELS = new Map([
  ['plan/update', '更新执行计划'],
  ['todo/update', '更新任务清单'],
  ['compaction/start', '压缩上下文'],
  ['compaction/end', '上下文压缩完成'],
]);

function assistantMessageText(event) {
  return (event?.data?.message?.content ?? [])
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
}

/** 工具名 → 中文动作，让进度卡读起来像人话。 */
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
]);

/** 截断到指定长度，超出用省略号，避免卡片被长参数撑爆。 */
function clip(text, max) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (!value) return '';
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function basename(path) {
  const value = typeof path === 'string' ? path.trim() : '';
  if (!value) return '';
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? value;
}

/**
 * 从工具的原始参数里提炼一个小尾巴，例如
 * `执行命令` → `执行命令 · npm test`、`抓取网页` → `抓取网页 · example.com/path`。
 */
export function describeToolArguments(name, rawArguments) {
  let args = null;
  if (typeof rawArguments === 'string' && rawArguments.trim()) {
    try {
      args = JSON.parse(rawArguments);
    } catch {
      args = null;
    }
  } else if (rawArguments && typeof rawArguments === 'object') {
    args = rawArguments;
  }
  if (!args || typeof args !== 'object') return '';
  const pick = (...keys) => {
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
  };
  if (name === 'bash' || name === 'shell') {
    return clip(condenseCommand(pick('command', 'cmd', 'script')), 46);
  }
  if (name === 'web_fetch') {
    const url = pick('url');
    try {
      const parsed = new URL(url);
      const path = parsed.pathname === '/' ? '' : parsed.pathname;
      return clip(`${parsed.host}${path}`, 46);
    } catch {
      return clip(url, 46);
    }
  }
  if (name === 'read' || name === 'write' || name === 'edit') {
    // 只显示文件名：完整路径在卡片里既占地方又没有信息量。
    return clip(basename(pick('file_path', 'path', 'filename')), 46);
  }
  if (name === 'glob' || name === 'grep') return clip(pick('pattern'), 46);
  if (name === 'web_search') return clip(pick('query', 'queries'), 46);
  if (name === 'task' || name === 'subagent') return clip(pick('description', 'prompt'), 46);
  return clip(pick('description', 'query', 'path', 'url', 'command'), 46);
}

/**
 * 把一条 shell 命令压成「看得出在做什么」的短片段。
 *
 * 例：
 *   cd /home/ubuntu/.dsh/profiles/web/node_modules/x && git log    → git log
 *   systemctl --user is-active dsh-web.service                     → systemctl is-active dsh-web.service
 *   cd /tmp && node e2e.mjs                                        → node e2e.mjs
 * 纯 cd 的命令保留最后一个目录名，避免变成空白。
 */
export function condenseCommand(raw) {
  let command = typeof raw === 'string' ? raw.trim() : '';
  if (!command) return '';
  // 换行命令只看最后一行；&& / ; 串联只看最后一段真正干活的部分。
  command = command.split(/\n/).filter((line) => line.trim()).pop() ?? command;
  const segments = command.split(/&&|;|\|\|/).map((part) => part.trim()).filter(Boolean);
  const meaningful = segments.filter((part) => !/^cd\s/i.test(part));
  // 整条命令只有 cd 时，退一步显示「进入 <目录名>」这类有意义的说法。
  if (meaningful.length === 0) {
    const target = (segments.at(-1) ?? command).replace(/^cd\s+/i, '').trim();
    return target ? `进入 ${basename(target)}` : '';
  }
  const picked = meaningful.at(-1) ?? command;
  // 去掉 --user / -u 之类的噪声开关后，保留主干。
  return picked
    .replace(/\s--user\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把一次工具结果压成一句摘要，例如「→ 12 行」「→ 失败」。 */
export function summarizeToolResult(data) {
  const message = data?.message;
  if (message?.isError === true) {
    const reason = data?.error?.reason;
    return reason ? `失败：${clip(reason, 30)}` : '失败';
  }
  const parts = Array.isArray(message?.content) ? message.content : [];
  const text = parts
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .trim();
  if (!text) return '完成';
  const lines = text.split('\n').filter((line) => line.trim()).length;
  if (lines > 1) return `${lines} 行输出`;
  // 单行结果取首个非空片段，避免把长字符串塞进卡片。
  const firstLine = text.split('\n').find((line) => line.trim()) ?? text;
  return clip(firstLine.trim(), 24);
}

/** 跟踪一次提问对应的 turn：从 user/message 的 source.rpcId 定位，直到 turn/end。 */
export class HarnessReplyTracker {
  #requestId;
  #lastSeq;
  #openTurn = null;
  #targetTurn = null;
  #stepText = new Map();
  /** callId → 工具名：tool/result 里没有 name，需要回查。 */
  #toolNames = new Map();
  #latestText = '';
  #finished = false;
  #reason = null;

  constructor({ requestId }) {
    this.#requestId = requestId;
    this.#lastSeq = -1;
  }

  get finished() {
    return this.#finished;
  }

  get answer() {
    return this.#latestText.trim();
  }

  get reason() {
    return this.#reason;
  }

  /**
   * 消费一条持久会话事件。
   * @param {object} event - `session/event` 的 event 载荷（{ seq, type, data }）。
   * @returns {{ type: string, text?: string, name?: string } | null} 供进度展示的更新。
   */
  consume(event) {
    if (!event || typeof event.type !== 'string') return null;
    const seq = event.seq ?? -1;
    if (seq <= this.#lastSeq) return null;
    this.#lastSeq = seq;

    if (event.type === 'turn/start') {
      this.#openTurn = event.data?.turn ?? null;
      return null;
    }

    if (event.type === 'user/message') {
      if (event.data?.source?.rpcId === this.#requestId) this.#targetTurn = this.#openTurn;
      return null;
    }
    if (this.#targetTurn === null) return null;

    if (event.type === 'turn/end') {
      if (event.data?.turn !== this.#targetTurn) return null;
      this.#finished = true;
      this.#reason = event.data?.reason ?? null;
      this.#openTurn = null;
      return null;
    }

    if (event.type === 'assistant/message') {
      const text = assistantMessageText(event);
      if (text && text !== this.#latestText) {
        this.#latestText = text;
        return { type: 'text', text };
      }
      return null;
    }

    if (event.type === 'tool/call') {
      const callId = String(event.data?.callId ?? '');
      const name = String(event.data?.name ?? event.data?.tool ?? '工具');
      // 记下工具名：tool/result 只有 callId，要靠它还原是哪一步。
      if (callId) this.#toolNames.set(callId, name);
      return {
        type: 'tool',
        name,
        detail: describeToolArguments(name, event.data?.arguments),
      };
    }
    if (event.type === 'tool/result') {
      const callId = String(event.data?.message?.toolCallId ?? event.data?.callId ?? '');
      const name = this.#toolNames.get(callId) ?? '';
      return {
        type: 'tool-done',
        name,
        detail: summarizeToolResult(event.data),
        error: event.data?.message?.isError === true,
      };
    }
    if (event.type === 'user/message') return null;
    // 其余阶段事件（如压缩、计划更新等）作为「阶段变化」播报出去。
    const phaseLabel = PHASE_LABELS.get(event.type);
    if (phaseLabel) return { type: 'phase', text: phaseLabel };
    return null;
  }
}

export class HarnessRpcError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'HarnessRpcError';
    this.code = code ?? 'internal';
  }
}

/** 会话已不存在（被删除或归档），调用方应新建会话。 */
export class HarnessSessionMissingError extends Error {
  constructor(sessionId) {
    super(`Harness 会话不存在：${sessionId}`);
    this.name = 'HarnessSessionMissingError';
    this.code = 'session-not-found';
  }
}

function normalizeError(error) {
  if (error?.name === 'HarnessSessionMissingError') return error;
  if (error?.code === 'session/not-found') return new HarnessSessionMissingError(error?.message ?? '');
  return error;
}

/**
 * 通过宿主进程内的 `sessionController` 服务驱动 Harness 会话。
 *
 * 不再使用 HTTP `/api`：0.2.1 起 `/api` 只接受已认证浏览器 Peer，
 * 第三方插件进程内没有会话票据；直接调用服务也更稳，
 * 不需要 `dshBin` 托管进程或端口探测。
 */
export class HarnessClient {
  #sessionController;
  #workspace;
  #agentPreset;
  #memberAgentPreset;
  #subscribeSessionEvents;

  constructor({
    sessionController,
    workspace,
    agentPreset = 'standard',
    memberAgentPreset = 'tuitui-member',
    subscribeSessionEvents,
  }) {
    if (!sessionController || typeof sessionController.create !== 'function') {
      throw new TypeError('dsh-tuitui 需要 DSH sessionController 服务');
    }
    if (typeof subscribeSessionEvents !== 'function') {
      throw new TypeError('dsh-tuitui 需要订阅 session/event 的能力');
    }
    this.#sessionController = sessionController;
    this.#workspace = workspace;
    this.#agentPreset = agentPreset;
    this.#memberAgentPreset = memberAgentPreset;
    this.#subscribeSessionEvents = subscribeSessionEvents;
  }

  /** 管理员会话使用的 agent 预设。 */
  get agentPreset() {
    return this.#agentPreset;
  }

  /** 非管理员（member）会话使用的受限预设：没有任何工具与技能。 */
  get memberAgentPreset() {
    return this.#memberAgentPreset;
  }

  /**
   * 新建 Harness 会话。
   * @param {string} [preset] - agent 预设 id；缺省用管理员预设。
   */
  async createSession(preset) {
    const agentPreset = typeof preset === 'string' && preset.trim() ? preset.trim() : this.#agentPreset;
    const created = await this.#sessionController.create({
      cwd: this.#workspace,
      agentPreset,
    });
    return created.sessionId;
  }

  /** 判断会话是否仍然存在（被删除/归档的会话不再可用）。 */
  async sessionExists(sessionId) {
    try {
      const value = await this.#sessionController.projections({ sessionId });
      return value !== null && value !== undefined;
    } catch (error) {
      if (error?.code === 'session/not-found') return false;
      throw normalizeError(error);
    }
  }

  /**
   * 取消会话里正在进行的一轮（用户 /stop 或任务超时时调用）。
   * 只中止当前活跃 turn，不清空待处理的 inbox。
   * @returns {Promise<boolean>} 是否成功向 Harness 递交了取消请求。
   */
  async cancel(sessionId) {
    if (typeof this.#sessionController.cancel !== 'function') return false;
    try {
      await this.#sessionController.cancel({ sessionId });
      return true;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  /**
   * 提交一次提问并等待该轮答复。
   * @param {string} sessionId - 目标会话。
   * @param {string} text - 提问内容。
   * @param {{ timeoutMs?: number, onUpdate?: (update: object) => void,
   *   extendWhile?: () => boolean }} [options] -
   *   `extendWhile` 返回 true 时，超时判定顺延一个完整窗口（用于提问正在
   *   推推里等用户回答，避免整轮先超时）。
   * @returns {Promise<string>} assistant 最终文本。
   */
  async ask(sessionId, text, options = {}) {
    const timeoutMs = options.timeoutMs ?? 600_000;
    const onUpdate = typeof options.onUpdate === 'function' ? options.onUpdate : null;
    const requestId = `tuitui-${randomUUID()}`;
    const tracker = new HarnessReplyTracker({ requestId });

    const dispose = this.#subscribeSessionEvents((session, event) => {
      if (!session || session.id !== sessionId) return;
      let update;
      try {
        update = tracker.consume(event);
      } catch {
        return;
      }
      if (update && onUpdate) {
        try {
          onUpdate(update);
        } catch {
          // 进度回调失败不影响主流程
        }
      }
    });

    const abort = new AbortController();
    try {
      try {
        await this.#sessionController.prompt({
          sessionId,
          mode: 'queue',
          requestId,
          content: [{ type: 'text', text }],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }, abort.signal);
      } catch (error) {
        throw normalizeError(error);
      }

      let deadline = Date.now() + timeoutMs;
      // 事件由订阅推送、同步写入 tracker，这里只等待它完成（200ms 粒度）。
      while (!tracker.finished) {
        if (Date.now() >= deadline) {
          let extended = false;
          try {
            extended = typeof options.extendWhile === 'function' && options.extendWhile() === true;
          } catch {
            extended = false;
          }
          if (extended) {
            // 提问还在推推里等用户回复：顺延整个窗口，等回答后再计时。
            deadline = Date.now() + timeoutMs;
          } else {
            throw new Error(`Harness 回复超时（${Math.round(timeoutMs / 1_000)} 秒）`);
          }
        }
        await sleep(200);
      }

      if (!tracker.answer) {
        throw new Error(
          `Harness 本轮没有返回文本${tracker.reason ? `（turn/end: ${JSON.stringify(tracker.reason)}）` : ''}`,
        );
      }
      return tracker.answer;
    } finally {
      abort.abort();
      try {
        dispose?.();
      } catch {
        // 忽略取消订阅失败
      }
    }
  }
}
