import type { Env, SessionPayload } from "../types/core.js";
import { htmlResponse, jsonResponse, errorResponse } from "../utils/responses.js";
import { requireOperator } from "../middleware/operatorAuth.js";
import { getCurrencyLabel } from "../utils/currency.js";
import { getRequestOrigin } from "../utils/validation.js";
import { renderReconciliationPage } from "../templates/reconciliationPage.js";
import { listShiftSummariesWithStatus } from "../utils/shiftSummary.js";
import { logger, getErrorMessage } from "../utils/logger.js";

export function handleReconciliationPage(request: Request, env: Env): Response {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;

  const host = getRequestOrigin(request);
  const currencyLabel = getCurrencyLabel(env);
  return htmlResponse(renderReconciliationPage({ host, currencyLabel }));
}

export async function handleReconciliationData(request: Request, env: Env): Promise<Response> {
  const auth = requireOperator(request, env);
  if (!auth.authorized) return auth.response;

  try {
    // The totals cover every shift; `summaries` holds the most recent rows only.
    const { summaries, totals, truncated, totalShifts, unread } = await listShiftSummariesWithStatus(env);

    return jsonResponse({
      summaries,
      venueTotals: totals,
      totalShifts,
      shiftsOmitted: totalShifts - summaries.length,
      // True when the shift-record listing hit its page bound: the totals are incomplete.
      truncated,
      // The listed shift records that could not be read: the totals are short by them (issue #204).
      unread,
    });
  } catch (e: unknown) {
    logger.error("Reconciliation data failed", { error: getErrorMessage(e) });
    return errorResponse("Failed to load reconciliation data", 500);
  }
}
