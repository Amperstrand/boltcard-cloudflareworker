import { logger, getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { htmlResponse } from "../utils/responses.js";
import { BUILD_REVISION } from "../utils/buildInfo.js";
import { requireOperator } from "../middleware/operatorAuth.js";
import { CARD_INDEX_PREFIX } from "../utils/cardIndex.js";
import { listShiftSummariesWithStatus, type VenueTotals } from "../utils/shiftSummary.js";
import { listNewestAuditEvents } from "../utils/auditLog.js";
import { AUDIT_NEWEST_LIMIT, CARD_STATE } from "../utils/constants.js";
import { renderHealthPage } from "../templates/healthPage.js";

interface SystemStatus {
  kv: 'ok' | 'error';
  durableObject: 'ok' | 'error' | 'not_configured';
  overall: 'healthy' | 'degraded' | 'down';
}

interface ProbeResult {
  ok: boolean;
  latencyMs: number;
}

async function checkKvHealth(env: Env): Promise<ProbeResult> {
  const start = Date.now();
  try {
    const testKey = 'health-' + Date.now();
    await env.UID_CONFIG.put(testKey, 'ok');
    const val = await env.UID_CONFIG.get(testKey);
    await env.UID_CONFIG.delete(testKey);
    return { ok: val === 'ok', latencyMs: Date.now() - start };
  } catch (e: unknown) {
    logger.error("KV health check failed", { error: getErrorMessage(e) });
    return { ok: false, latencyMs: Date.now() - start };
  }
}

async function checkDoHealth(env: Env): Promise<{ status: 'ok' | 'error' | 'not_configured'; latencyMs: number }> {
  const start = Date.now();
  if (!env?.CARD_REPLAY) return { status: 'not_configured', latencyMs: 0 };
  try {
    const doId = env.CARD_REPLAY.idFromName('__health_check__');
    const stub = env.CARD_REPLAY.get(doId);
    const resp = await stub.fetch(new Request('https://card-replay.internal/card-state'));
    return { status: resp.ok ? 'ok' : 'error', latencyMs: Date.now() - start };
  } catch (e: unknown) {
    logger.error("DO health check failed", { error: getErrorMessage(e) });
    return { status: 'error', latencyMs: Date.now() - start };
  }
}

export async function handleHealthPage(request: Request, env: Env): Promise<Response> {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;
  return htmlResponse(renderHealthPage());
}

export async function handleHealthData(request: Request, env: Env): Promise<Response> {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;

  const startTime = Date.now();

  const [kvProbe, doProbe] = await Promise.all([
    checkKvHealth(env),
    checkDoHealth(env),
  ]);

  const systemStatus: SystemStatus = {
    kv: kvProbe.ok ? 'ok' : 'error',
    durableObject: doProbe.status,
    overall: kvProbe.ok && doProbe.status === 'ok' ? 'healthy' : !kvProbe.ok && doProbe.status !== 'ok' ? 'down' : 'degraded',
  };

  // Every shift, like the other reports (D-039). The health page itself stays
  // available when these records cannot be read: the figure is then absent (null),
  // never zero, which would read as a venue where nothing was ever paid in.
  let financialTotals: VenueTotals | null = null;
  try {
    const listing = await listShiftSummariesWithStatus(env);
    // Totals that are known to be incomplete are absent too: a shift record that
    // could not be read, or a listing cut at its page bound, and the page would
    // show what was read as the venue's totals (issue #204).
    financialTotals = listing.unread > 0 || listing.truncated ? null : listing.totals;
  } catch (e: unknown) {
    logger.warn("Failed to aggregate financial totals", { error: getErrorMessage(e) });
  }

  let recentEvents: Record<string, unknown>[] | null = null;
  try {
    // The newest events, not the first ten keys of the store (issue #203).
    const result = await listNewestAuditEvents(env, { limit: AUDIT_NEWEST_LIMIT });
    recentEvents = result.events;
  } catch (e: unknown) {
    logger.warn("Failed to list audit events", { error: getErrorMessage(e) });
  }

  return jsonResponse({
    system: systemStatus,
    latency: {
      kvMs: kvProbe.latencyMs,
      doMs: doProbe.status === 'not_configured' ? null : doProbe.latencyMs,
    },
    version: BUILD_REVISION,
    timestamp: new Date().toISOString(),
    responseTimeMs: Date.now() - startTime,
    // The cards are counted by their own request, one index page at a time
    // (handleHealthCards). Null, not zero: an absent figure must not read as
    // "no cards".
    cards: null,
    cardsPath: HEALTH_CARDS_PATH,
    financials: financialTotals,
    recentEvents,
  });
}

/** Where the health page counts the cards, one index page per request. */
export const HEALTH_CARDS_PATH = '/operator/health/cards';

/**
 * Indexed cards read by one request: one listing and this many reads, 1,000 store operations in all.
 * That is the most a Worker on the Free plan may make of one request; a paid plan allows more.
 */
export const HEALTH_CARDS_PAGE_SIZE = 999;

const TOP_BALANCES_SHOWN = 10;
const HOUR = 60 * 60 * 1000;
const MAX_CURSOR_LENGTH = 512;

type IndexedCard = { uid: string; state: string; balance?: number; updatedAt: number };

/** What `indexCard()` writes (utils/cardIndex.ts), and nothing else that parses. */
function isIndexedCard(value: unknown): value is IndexedCard {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const isFiniteNumber = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n);
  return (
    typeof record.uid === 'string' &&
    typeof record.state === 'string' &&
    isFiniteNumber(record.updatedAt) &&
    (record.balance === undefined || isFiniteNumber(record.balance))
  );
}

function emptyCardCounts(): Record<string, number> {
  return {
    [CARD_STATE.ACTIVE]: 0,
    [CARD_STATE.DISCOVERED]: 0,
    [CARD_STATE.PENDING]: 0,
    [CARD_STATE.KEYS_DELIVERED]: 0,
    [CARD_STATE.TERMINATED]: 0,
    [CARD_STATE.WIPE_REQUESTED]: 0,
    total: 0,
  };
}

/**
 * The card figures of one page of the card index, and the cursor of the next page.
 *
 * Every indexed card is read with its own store read. In the data request above, that was about
 * 8,000 reads before the shift records on the public deployment, and the reads that followed
 * failed in the same invocation: the page answered zero financial activity (issue #168). So the
 * page asks for the cards one index page at a time, and no request grows with the number of cards.
 * A listed record that cannot be read, or that is not a card, is counted as unread and said so; it is
 * not dropped as if absent. A record gone between the listing and the read is not a card any more.
 * A cursor the store does not know ends the listing there, as an empty page.
 */
export async function handleHealthCards(request: Request, env: Env): Promise<Response> {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;

  const cursor = new URL(request.url).searchParams.get('cursor');
  if (cursor !== null && (cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH)) {
    return errorResponse('Invalid cursor', 400);
  }

  const kv = env.UID_CONFIG;
  let page: KVNamespaceListResult<unknown>;
  try {
    page = await kv.list({ prefix: CARD_INDEX_PREFIX, limit: HEALTH_CARDS_PAGE_SIZE, cursor: cursor ?? undefined });
  } catch (e: unknown) {
    logger.warn("Health cards page could not be listed", { error: getErrorMessage(e) });
    return errorResponse('Failed to list cards', 500);
  }

  const reads = await Promise.allSettled(page.keys.map((key) => kv.get(key.name)));
  const cards: IndexedCard[] = [];
  let unread = 0;
  for (let i = 0; i < reads.length; i++) {
    const read = reads[i]!;
    if (read.status === 'rejected') {
      unread++;
      continue;
    }
    // Gone between the listing and the read: not a card any more.
    if (read.value === null) continue;
    let record: unknown;
    try {
      record = JSON.parse(read.value);
    } catch {
      record = undefined;
    }
    if (isIndexedCard(record)) {
      cards.push(record);
    } else {
      unread++;
    }
  }
  // One line per page, with the counts and without the keys: the public deployment has about
  // eight pages, and this runs on every count of the health page.
  if (unread > 0) {
    logger.warn("Health cards page: some cards could not be read", { listed: page.keys.length, unread });
  }

  const cardCounts = emptyCardCounts();
  const now = Date.now();
  const seen = { last1h: 0, last24h: 0, last7d: 0 };
  const topBalances: { uid: string; balance: number; state: string; updatedAt: number }[] = [];
  for (const card of cards) {
    if (card.state in cardCounts) cardCounts[card.state]!++;
    cardCounts.total!++;

    const age = now - card.updatedAt;
    if (age <= HOUR) seen.last1h++;
    if (age <= 24 * HOUR) seen.last24h++;
    if (age <= 7 * 24 * HOUR) seen.last7d++;

    const balance = card.balance ?? 0;
    if (balance > 0) {
      topBalances.push({ uid: card.uid, balance, state: card.state, updatedAt: card.updatedAt });
    }
  }
  topBalances.sort((a, b) => b.balance - a.balance);
  topBalances.length = Math.min(topBalances.length, TOP_BALANCES_SHOWN);

  return jsonResponse({
    cards: cardCounts,
    seen,
    topBalances,
    nextCursor: page.list_complete ? null : (page.cursor ?? null),
    read: { listed: page.keys.length, unread },
  });
}
