import { randomUUID } from "node:crypto";
import { publicationRevisionFor } from "../domain/content/publication-events.js";
import type {
  McpEventDelivery,
  McpEventSubscription,
  McpEventSubscriptionStore,
  WebhookRequestTransport,
} from "../interfaces/mcp/events.js";
import { eventDeliveryId, sendWebhookEvent } from "../interfaces/mcp/events.js";
import type { ContentRepository } from "../infrastructure/persistence/content-store.js";

const retryDelayMs = [60_000, 5 * 60_000, 20 * 60_000, 60 * 60_000] as const;
const maxAttempts = 5;
const leaseMs = 30_000;

const errorCategory = (error: unknown): string => {
  const code = error instanceof Error ? error.message : "";
  return [
    "callback_not_public",
    "callback_timeout",
    "callback_unreachable",
    "callback_redirect_blocked",
    "event_too_large",
  ].includes(code)
    ? code
    : "delivery_error";
};

export type DispatchResult =
  { status: "disabled" } | { status: "ran"; delivered: number; retried: number; obsolete: number };

/** Drains durable per-subscription claims. Event IDs are retained across retries. */
export const dispatchPendingMcpEvents = async (
  content: ContentRepository,
  subscriptions: McpEventSubscriptionStore,
  options: {
    enabled?: boolean;
    now?: () => Date;
    transport?: WebhookRequestTransport;
    scanState?: { cursor?: string };
    pageSize?: number;
  } = {},
): Promise<DispatchResult> => {
  const enabled = options.enabled ?? process.env.MCP_EVENTS_ENABLED === "true";
  if (!enabled) return { status: "disabled" };

  let delivered = 0;
  let retried = 0;
  let obsolete = 0;
  const now = options.now ?? (() => new Date());
  const initialTime = now().toISOString();
  await subscriptions.expireExhaustedEventDeliveries(initialTime, maxAttempts);
  const activeSubscriptions = await subscriptions.listActiveEventSubscriptions(
    "publication.ready_for_review",
    initialTime,
  );
  if (!activeSubscriptions.length) return { status: "ran", delivered, retried, obsolete };

  const scanState = options.scanState ?? {};
  const candidates = await content.listPublicationEventCandidates(scanState.cursor, options.pageSize ?? 100);
  if (!candidates.length) {
    scanState.cursor = undefined;
    return { status: "ran", delivered, retried, obsolete };
  }
  scanState.cursor = candidates[candidates.length - 1]!.id;

  for (const item of candidates) {
    for (const event of item.publicationEvents ?? []) {
      if (event.name !== "publication.ready_for_review") continue;
      for (const snapshot of activeSubscriptions) {
        if (event.createdAt < snapshot.createdAt || event.createdAt >= snapshot.expiresAt) continue;
        const id = eventDeliveryId(event.id, snapshot.id);
        const pending: McpEventDelivery = {
          id,
          eventId: event.id,
          publicationId: item.id,
          revision: event.revision,
          subscriptionId: snapshot.id,
          status: "pending",
          attempts: 0,
          nextAttemptAt: event.createdAt,
        };
        await subscriptions.ensureEventDelivery(pending);
        const currentSubscriptionBeforeClaim = await subscriptions.getEventSubscription(snapshot.ownerId, snapshot.id);
        const claimTime = now();
        if (
          !currentSubscriptionBeforeClaim ||
          Date.parse(currentSubscriptionBeforeClaim.expiresAt) <= claimTime.getTime() ||
          event.createdAt < currentSubscriptionBeforeClaim.createdAt ||
          event.createdAt >= currentSubscriptionBeforeClaim.expiresAt
        )
          continue;
        const leaseToken = randomUUID();
        const claim = await subscriptions.claimEventDelivery(
          id,
          leaseToken,
          claimTime.toISOString(),
          leaseMs,
          maxAttempts,
        );
        if (!claim) continue;

        try {
          const current = await content.get(item.id);
          const subscription: McpEventSubscription | undefined = await subscriptions.getEventSubscription(
            snapshot.ownerId,
            snapshot.id,
          );
          const sendAt = now();
          if (
            !current ||
            publicationRevisionFor(current) !== event.revision ||
            !subscription ||
            Date.parse(subscription.expiresAt) <= sendAt.getTime() ||
            event.createdAt < subscription.createdAt ||
            event.createdAt >= subscription.expiresAt
          ) {
            if (await subscriptions.finishEventDelivery(id, leaseToken, { status: "obsolete" })) obsolete += 1;
            continue;
          }
          if (claim.leaseExpiresAt && Date.parse(claim.leaseExpiresAt) - sendAt.getTime() < 10_000) {
            const outcome = await subscriptions.finishEventDelivery(id, leaseToken, {
              status: "retry",
              category: "lease_deadline_too_close",
              nextAttemptAt: new Date(sendAt.getTime() + 1000).toISOString(),
            });
            if (outcome) retried += 1;
            continue;
          }
          const result = await sendWebhookEvent(
            { id: subscription.id, callbackUrl: subscription.callbackUrl, secret: subscription.secret },
            {
              eventId: event.id,
              name: event.name,
              timestamp: event.createdAt,
              data: { publicationId: item.id, revision: event.revision },
              cursor: null,
            },
            options.transport,
          );
          if (result.accepted) {
            if (
              await subscriptions.finishEventDelivery(id, leaseToken, { status: "delivered", at: now().toISOString() })
            )
              delivered += 1;
          } else {
            const terminal = claim.attempts >= maxAttempts;
            const backoff = retryDelayMs[Math.min(claim.attempts - 1, retryDelayMs.length - 1)]!;
            const outcome = await subscriptions.finishEventDelivery(id, leaseToken, {
              status: terminal ? "dead" : "retry",
              category: `http_${result.status}`,
              ...(!terminal ? { nextAttemptAt: new Date(now().getTime() + backoff).toISOString() } : {}),
            });
            if (outcome && !terminal) retried += 1;
          }
        } catch (error) {
          const terminal = claim.attempts >= maxAttempts;
          const backoff = retryDelayMs[Math.min(claim.attempts - 1, retryDelayMs.length - 1)]!;
          const outcome = await subscriptions.finishEventDelivery(id, leaseToken, {
            status: terminal ? "dead" : "retry",
            category: errorCategory(error),
            ...(!terminal ? { nextAttemptAt: new Date(now().getTime() + backoff).toISOString() } : {}),
          });
          if (outcome && !terminal) retried += 1;
        }
      }
    }
  }
  return { status: "ran", delivered, retried, obsolete };
};
