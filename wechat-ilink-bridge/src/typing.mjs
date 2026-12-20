// Typing indicator manager for the iLink bridge.
//
// On an allowlisted inbound message the listener immediately shows
// "正在输入" in WeChat (getconfig -> typing_ticket, then sendtyping
// status=1), renews it every few seconds while the worker agent is still
// processing, and cancels it (status=2) once the reply has been sent.
//
// Safety: the typing ticket is a credential-like value. It is cached only
// in process memory (never written to disk, never logged), and every
// failure here is swallowed so typing can never block receiving messages.

export const TYPING_RENEW_MS = 5_000;
export const TYPING_TICKET_TTL_MS = 24 * 60 * 60 * 1000;
export const TYPING_MAX_MS = 15 * 60 * 1000;
const TICKET_FAILURE_BACKOFF_MS = 60_000;

export class TypingManager {
  constructor(
    client,
    {
      renewMs = TYPING_RENEW_MS,
      ticketTtlMs = TYPING_TICKET_TTL_MS,
      maxTypingMs = TYPING_MAX_MS,
      isReplied = () => false,
      onError = () => {},
      now = () => Date.now(),
      setIntervalImpl = setInterval,
      clearIntervalImpl = clearInterval,
    } = {},
  ) {
    this.client = client;
    this.renewMs = renewMs;
    this.ticketTtlMs = ticketTtlMs;
    this.maxTypingMs = maxTypingMs;
    this.isReplied = isReplied;
    this.onError = onError;
    this.now = now;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    // userId -> { ticket, fetchedAt, nextAttemptAt }
    this.ticketCache = new Map();
    // messageId -> { userId, contextToken, startedAt, timer }
    this.active = new Map();
  }

  async ticketFor(userId, contextToken) {
    const cached = this.ticketCache.get(userId);
    const now = this.now();
    if (cached?.ticket && now - cached.fetchedAt < this.ticketTtlMs) {
      return cached.ticket;
    }
    if (cached && now < cached.nextAttemptAt) return cached.ticket || "";
    try {
      const result = await this.client.getConfig({ ilinkUserId: userId, contextToken });
      if (result?.ret === 0 && result.typing_ticket) {
        this.ticketCache.set(userId, {
          ticket: result.typing_ticket,
          fetchedAt: now,
          nextAttemptAt: 0,
        });
        return result.typing_ticket;
      }
      throw new Error(`getconfig ret=${result?.ret ?? "unknown"}`);
    } catch (error) {
      this.ticketCache.set(userId, {
        ticket: cached?.ticket || "",
        fetchedAt: cached?.fetchedAt || 0,
        nextAttemptAt: now + TICKET_FAILURE_BACKOFF_MS,
      });
      this.onError(error);
      return cached?.ticket || "";
    }
  }

  async sendStatus(entry, status) {
    const ticket = await this.ticketFor(entry.userId, entry.contextToken);
    if (!ticket) return false;
    await this.client.sendTyping({
      ilinkUserId: entry.userId,
      typingTicket: ticket,
      status,
    });
    return true;
  }

  // Fire-and-forget: callers must not await this on the receive path.
  start(messageId, { userId, contextToken } = {}) {
    if (!messageId || !userId || this.active.has(messageId)) return;
    const entry = {
      userId,
      contextToken: contextToken || "",
      startedAt: this.now(),
      timer: null,
    };
    this.active.set(messageId, entry);
    entry.timer = this.setIntervalImpl(() => {
      void this.tick(messageId);
    }, this.renewMs);
    entry.timer?.unref?.();
    void this.sendStatus(entry, 1).catch((error) => this.onError(error));
  }

  async tick(messageId) {
    const entry = this.active.get(messageId);
    if (!entry) return;
    let replied = false;
    try {
      replied = Boolean(this.isReplied(messageId));
    } catch {}
    if (replied || this.now() - entry.startedAt >= this.maxTypingMs) {
      await this.stop(messageId);
      return;
    }
    try {
      await this.sendStatus(entry, 1);
    } catch (error) {
      this.onError(error);
    }
  }

  async stop(messageId) {
    const entry = this.active.get(messageId);
    if (!entry) return;
    this.active.delete(messageId);
    if (entry.timer) this.clearIntervalImpl(entry.timer);
    try {
      await this.sendStatus(entry, 2);
    } catch (error) {
      this.onError(error);
    }
  }

  async stopAll() {
    await Promise.all([...this.active.keys()].map((id) => this.stop(id)));
  }

  get activeCount() {
    return this.active.size;
  }
}

// Best-effort typing cancel from a short-lived process (send-to /
// send-image-to) that does not share the listener's in-memory ticket cache.
export async function cancelTyping(client, { userId, contextToken } = {}) {
  if (!userId) return false;
  try {
    const result = await client.getConfig({ ilinkUserId: userId, contextToken });
    if (result?.ret !== 0 || !result.typing_ticket) return false;
    await client.sendTyping({
      ilinkUserId: userId,
      typingTicket: result.typing_ticket,
      status: 2,
    });
    return true;
  } catch {
    return false;
  }
}
