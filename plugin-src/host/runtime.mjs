import { TuituiBotClient } from '@qihoo/tuitui-bot-sdk';

import { createTuituiBridgeStatus, TuituiHarnessBridge } from './bridge.mjs';

function timeoutError() {
  const error = new Error('推推 WebSocket 未在超时时间内连接成功');
  error.code = 'connect-timeout';
  return error;
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function createTuituiRuntimeStatus() {
  return {
    startedAt: null,
    ready: false,
    connectionState: 'idle',
    harnessReachable: false,
    lastCheckedAt: null,
    lastConnectedAt: null,
    lastDisconnectedAt: null,
    lastEventAt: null,
    lastError: null,
    ...createTuituiBridgeStatus(),
  };
}

/**
 * 单个推推机器人的运行实例：持有 TuituiBotClient 事件订阅，
 * 把 SINGLE_CHAT / GROUP_CHAT 事件转交给 TuituiHarnessBridge。
 * SDK 内部负责断线重连；stop() 才会永久停止订阅。
 */
export class TuituiRuntime {
  #config;
  #appSecret;
  #harness;
  #state;
  #logger;
  #replyTimeoutMs;
  #connectTimeoutMs;
  #createClient;
  #getSecurity;
  #workspace;
  #shellTimeoutMs;
  #adminPreset;
  #memberPreset;
  #ensureMemberPreset;
  #questions;
  #ackEmoji;
  #progressEnabled;
  #progressIntervalMs;
  #status = createTuituiRuntimeStatus();
  #client = null;
  #bridge = null;
  #subscription = null;
  #starting = null;

  constructor({
    config,
    appSecret,
    harness,
    state,
    logger = console,
    replyTimeoutMs = 600_000,
    connectTimeoutMs = 30_000,
    getSecurity = () => ({}),
    workspace,
    shellTimeoutMs = 120_000,
    adminPreset,
    memberPreset,
    ensureMemberPreset,
    questions = null,
    ackEmoji = '收到',
    progressEnabled = true,
    progressIntervalMs = undefined,
    createClient = (appId, appSecret) => new TuituiBotClient(appId, appSecret),
  }) {
    if (!config || !appSecret || !harness || !state) {
      throw new TypeError('TuituiRuntime requires config, app secret, Harness, and state');
    }
    this.#config = config;
    this.#appSecret = appSecret;
    this.#harness = harness;
    this.#state = state;
    this.#logger = logger;
    this.#replyTimeoutMs = replyTimeoutMs;
    this.#connectTimeoutMs = connectTimeoutMs;
    this.#getSecurity = getSecurity;
    this.#workspace = workspace;
    this.#shellTimeoutMs = shellTimeoutMs;
    this.#adminPreset = adminPreset;
    this.#memberPreset = memberPreset;
    this.#ensureMemberPreset = ensureMemberPreset;
    this.#questions = questions;
    this.#ackEmoji = ackEmoji;
    this.#progressEnabled = progressEnabled !== false;
    this.#progressIntervalMs = progressIntervalMs;
    this.#createClient = createClient;
  }

  get status() {
    return structuredClone(this.#status);
  }

  async start() {
    if (this.#status.ready && this.#subscription) return this.status;
    if (this.#starting) return this.#starting;
    this.#starting = this.#start().finally(() => {
      this.#starting = null;
    });
    return this.#starting;
  }

  async #start() {
    await this.stop();
    this.#status.startedAt = new Date().toISOString();
    this.#status.connectionState = 'connecting';
    this.#status.lastError = null;
    // 插件与 Harness 同进程，sessionController 已由依赖注入保证可用。
    this.#status.harnessReachable = true;

    const client = this.#createClient(this.#config.appId, this.#appSecret);
    if (!client?.event || !client?.im || !client?.to) {
      throw new TypeError('推推客户端工厂返回了无效实例');
    }
    this.#client = client;
    this.#bridge = new TuituiHarnessBridge({
      bot: {
        // 发送接口把消息 id 放在 msgid 或 msgids[0].msgid（与 SDK 内部
        // sendInteractive 的归一化一致）。统一归一化后返回，进度播报
        // 才能拿到 id 做原地改写；否则会退化成刷屏发新消息。
        sendText: async (target, text) => {
          const response = await client.im.sendText({ to: target, text });
          const messageId = response?.msgid ?? response?.msgids?.[0]?.msgid;
          return messageId ? { ...response, messageId } : response;
        },
        // 原地改写已发送的消息（进度刷新用），静默更新不重复推送通知。
        editText: typeof client.im.modifyText === 'function'
          ? (target, messageId, text) => client.im.modifyText({
            to: target,
            messageId,
            text,
            withoutPush: true,
          })
          : undefined,
        // 交互式卡片：进度卡的理想形态（标题/正文/页脚排版）。
        sendCard: typeof client.im.sendInteractive === 'function'
          ? (target, card) => client.im.sendInteractive({ to: target, interactive: card })
          : undefined,
        editCard: typeof client.im.modifyInteractive === 'function'
          ? (target, messageId, card) => client.im.modifyInteractive({
            to: target,
            messageId,
            interactive: card,
          })
          : undefined,
        // 收到用户消息后挂一个「收到」表情；SDK 用 emoji_reaction 修改消息。
        react: (target, messageId, emoji) => client.im
          .emojiReaction({ to: target, messageId, emoji })
          .then(() => undefined),
      },
      harness: this.#harness,
      state: this.#state,
      status: this.#status,
      logger: this.#logger,
      replyTimeoutMs: this.#replyTimeoutMs,
      getSecurity: this.#getSecurity,
      workspace: this.#workspace,
      shellTimeoutMs: this.#shellTimeoutMs,
      adminPreset: this.#adminPreset,
      memberPreset: this.#memberPreset,
      ensureMemberPreset: this.#ensureMemberPreset,
      questions: this.#questions,
      ackEmoji: this.#ackEmoji,
      botId: this.#config.botId,
      progressEnabled: this.#progressEnabled,
      progressIntervalMs: this.#progressIntervalMs,
    });

    let readyResolve;
    let readyReject;
    const ready = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const markConnected = () => {
      const now = Date.now();
      this.#status.ready = true;
      this.#status.connectionState = 'connected';
      this.#status.lastCheckedAt = now;
      this.#status.lastConnectedAt = now;
      this.#status.lastError = null;
      readyResolve();
    };

    this.#subscription = client.event.subscribe({
      onConnected: markConnected,
      onEvent: (body) => this.#onEvent(body),
      onDisconnected: (reason) => {
        // SDK 会自行重连，但「已连接」状态必须立即失效：否则控制器会一直
        // 认为机器人健康，永远不会重建连接（长连接僵死时的常见故障）。
        this.#status.ready = false;
        this.#status.connectionState = 'disconnected';
        this.#status.lastCheckedAt = Date.now();
        this.#status.lastDisconnectedAt = Date.now();
        this.#status.lastError = reason?.message ?? String(reason ?? '连接已断开');
        this.#logger.warn?.(
          `[dsh-tuitui] bot ${this.#config.botId} disconnected (SDK 自动重连中):`,
          reason?.message ?? reason,
        );
      },
      onError: (error) => {
        this.#status.lastError = error?.message ?? String(error);
        if (!this.#status.ready) readyReject(error);
        else this.#logger.warn?.(`[dsh-tuitui] bot ${this.#config.botId} connection error:`, error);
      },
    });

    let timer;
    try {
      await Promise.race([
        ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), this.#connectTimeoutMs);
        }),
      ]);
      return this.status;
    } catch (error) {
      this.#status.ready = false;
      this.#status.connectionState = 'failed';
      this.#status.lastError = error?.message ?? String(error);
      await this.stop();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  #onEvent(body) {
    const eventName = body?.event;
    if (eventName !== this.#client.event.SINGLE_CHAT && eventName !== this.#client.event.GROUP_CHAT) return;
    this.#status.lastEventAt = new Date().toISOString();
    const isGroup = eventName === this.#client.event.GROUP_CHAT;
    let content = '';
    try {
      content = this.#client.event.renderMessageBody(body.data);
    } catch (error) {
      this.#logger.warn?.('[dsh-tuitui] failed to render message body:', error);
    }
    const messageId = typeof body?.data?.msgid === 'string' && body.data.msgid
      ? body.data.msgid
      : `${body.cid}:${body.timestamp ?? Date.now()}`;
    // 发送人身份：账号/uid 来自事件顶层，昵称兼容多种字段命名。
    const senderName = cleanString(body.user_name ?? body.nick_name ?? body.nickname
      ?? body.data?.user_name ?? body.data?.nick_name);
    this.#bridge?.accept({
      messageId,
      platformMessageId: typeof body?.data?.msgid === 'string' ? body.data.msgid : '',
      conversationId: body.cid,
      kind: isGroup ? 'group' : 'direct',
      senderId: body.user_account || body.uid,
      senderUid: body.uid,
      senderName,
      senderIsBot: body.user_is_bot === true,
      addressed: isGroup ? body?.data?.at_me === true : true,
      content,
      replyTarget: isGroup
        ? this.#client.to.group(body.group_id)
        : this.#client.to.account(body.user_account),
    });
  }

  async stop() {
    const subscription = this.#subscription;
    const bridge = this.#bridge;
    this.#subscription = null;
    this.#client = null;
    this.#bridge = null;
    // 先放弃正在等推推回复的提问并解绑，否则 waitForIdle 会一直卡到问题超时。
    this.#questions?.cancelBot(this.#config.botId);
    this.#questions?.unbindBot(this.#config.botId);
    try {
      subscription?.unsubscribe();
    } catch (error) {
      this.#logger.warn?.(`[dsh-tuitui] bot ${this.#config.botId} failed to unsubscribe cleanly:`, error);
    }
    await bridge?.waitForIdle();
    this.#status.ready = false;
    this.#status.connectionState = 'idle';
    return this.status;
  }
}
