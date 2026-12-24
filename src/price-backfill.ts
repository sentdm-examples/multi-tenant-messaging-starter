import { errorMessage } from './errors';
import type { Sent } from './sent';
import type { Store } from './store';

// A pass runs at most once per hour, and only touches messages delivered at
// least five minutes ago, so it never races the price read the webhook or the
// send just started. Older rows first: the pass works through the backlog.
const BACKFILL_EVERY_MS = 60 * 60_000;
const BACKFILL_MIN_AGE_MS = 5 * 60_000;
const BACKFILL_BATCH = 25;

export interface PriceBackfillDeps {
  store: Store;
  sent: Sent;
  now: () => number;
}

/**
 * Retries reading the price of delivered messages that still have none.
 *
 * A delivered event can arrive before the Sent id is known, and a price read
 * can fail once. Without a retry the usage price stays 0 forever. Each pass
 * picks up the oldest unpriced delivered rows (bounded, so a broken Sent
 * cannot grow the pass without limit) and reads their price one by one; a row
 * that still fails is simply picked up by a later pass.
 */
export function createPriceBackfill(deps: PriceBackfillDeps): () => Promise<void> {
  const { store, sent, now } = deps;
  let lastRun = 0;

  return async () => {
    if (now() - lastRun < BACKFILL_EVERY_MS) return;
    lastRun = now();
    const rows = await store.listUnpricedDelivered(BACKFILL_BATCH, new Date(now() - BACKFILL_MIN_AGE_MS));
    for (const row of rows) {
      try {
        if (!row.sentMessageId) continue;
        const tenant = await store.getTenant(row.tenantId);
        if (!tenant?.profileId) continue;
        const { price } = await sent.forProfile(tenant.profileId).retrieveMessage(row.sentMessageId);
        if (price !== null) await store.setPrice(row.tenantId, row.sentMessageId, price);
      } catch (err) {
        console.error(`Could not backfill the price of message ${row.id}: ${errorMessage(err)}`);
      }
    }
  };
}
