// Asynchronous inbound-media pipeline.
//
// Records are persisted first with mediaPending=true so text in the same
// batch and the next long poll are never blocked by a CDN download. Image
// downloads then run in the background with a global concurrency cap and
// atomically update the record as each attachment lands. The hook wakes the
// worker immediately and flags pending media in its payload; the worker
// waits for mediaPending to clear instead of mistaking "not downloaded yet"
// for "no image was sent". Download failures degrade the record
// (mediaStatus partial/failed + mediaError) rather than losing the message.

import { mapWithConcurrency } from "./media.mjs";

export const MEDIA_CONCURRENCY = 3;

/**
 * Create a runner that downloads all image items for a message in parallel
 * (bounded globally across messages) and reports progress through
 * updateRecord(messageId, mutator), which must apply the mutation under the
 * inbox lock and persist atomically.
 *
 * downloadOne(item, index) resolves to an attachment {type,path,bytes,...}
 * or null when the item carries no media reference; it throws on failure.
 */
export function createMediaJobRunner({
  concurrency = MEDIA_CONCURRENCY,
  downloadOne,
  updateRecord,
  now = () => new Date().toISOString(),
  onError = () => {},
} = {}) {
  // Global semaphore so bursts across messages cannot open unbounded
  // parallel CDN downloads.
  let active = 0;
  const waiters = [];
  const acquire = () =>
    new Promise((resolve) => {
      if (active < concurrency) {
        active += 1;
        resolve();
      } else {
        waiters.push(resolve);
      }
    });
  const release = () => {
    const next = waiters.shift();
    if (next) next();
    else active -= 1;
  };

  async function schedule(messageId, items) {
    if (!items.length) return { status: "none", attachments: 0, failures: 0 };
    let failures = 0;
    let succeeded = 0;
    const errors = [];
    await mapWithConcurrency(items, concurrency, async ({ item, index }) => {
      await acquire();
      let attachment = null;
      let failure = "";
      try {
        attachment = await downloadOne(item, index, messageId);
        if (!attachment) failure = "image item carried no media reference";
      } catch (error) {
        failure = `image download failed: ${error.message}`;
        onError(messageId, error);
      } finally {
        release();
      }
      if (attachment) succeeded += 1;
      else {
        failures += 1;
        errors.push(failure);
      }
      const done = succeeded + failures;
      const finished = done === items.length;
      await updateRecord(messageId, (record) => {
        if (attachment) {
          record.attachments = [...(record.attachments || []), { index, ...attachment }].sort(
            (a, b) => (a.index ?? 0) - (b.index ?? 0),
          );
        }
        record.mediaPendingCount = items.length - done;
        if (finished) {
          record.mediaPending = false;
          record.mediaStatus = failures === 0 ? "ready" : succeeded > 0 ? "partial" : "failed";
          record.mediaReadyAt = now();
          if (errors.length) record.mediaError = errors.join("; ");
        }
      });
    });
    return {
      status: failures === 0 ? "ready" : succeeded > 0 ? "partial" : "failed",
      attachments: succeeded,
      failures,
    };
  }

  return { schedule };
}

/**
 * Media download references (query param + AES key) are deliberately not
 * persisted, so a record still marked pending after a listener restart can
 * never finish downloading. Finalize such records as interrupted so the
 * worker is woken with a clear degradation instead of waiting forever.
 * Returns how many records were finalized.
 */
export function finalizeInterruptedMedia(messages, nowIso = new Date().toISOString()) {
  let count = 0;
  for (const record of messages) {
    if (!record?.mediaPending) continue;
    record.mediaPending = false;
    record.mediaPendingCount = 0;
    record.mediaStatus = (record.attachments || []).length ? "partial" : "failed";
    record.mediaReadyAt = nowIso;
    record.mediaError = "image download interrupted by listener restart";
    count += 1;
  }
  return count;
}
