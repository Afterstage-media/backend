import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { Address4, Address6 } from "ip-address";
import { z } from "zod";

export type McpEventSubscription = {
  id: string;
  ownerId: string;
  name: "publication.ready_for_review";
  arguments: Record<string, never>;
  callbackUrl: string;
  secret: string;
  expiresAt: string;
  createdAt: string;
  active: true;
};

export type McpEventDelivery = {
  id: string;
  eventId: string;
  publicationId: string;
  revision: string;
  subscriptionId: string;
  status: "pending" | "in_flight" | "retry" | "delivered" | "dead" | "obsolete";
  attempts: number;
  nextAttemptAt: string;
  leaseToken?: string;
  leaseExpiresAt?: string;
  lastErrorCategory?: string;
  deliveredAt?: string;
};

export interface McpEventSubscriptionStore {
  putEventSubscription(subscription: McpEventSubscription): Promise<void>;
  getEventSubscription(ownerId: string, id: string): Promise<McpEventSubscription | undefined>;
  deleteEventSubscription(ownerId: string, id: string): Promise<boolean>;
  listActiveEventSubscriptions(name: McpEventSubscription["name"], at: string): Promise<McpEventSubscription[]>;
  ensureEventDelivery(delivery: McpEventDelivery): Promise<void>;
  claimEventDelivery(
    id: string,
    leaseToken: string,
    now: string,
    leaseMs: number,
    maxAttempts: number,
  ): Promise<McpEventDelivery | undefined>;
  finishEventDelivery(
    id: string,
    leaseToken: string,
    outcome:
      | { status: "delivered"; at: string }
      | { status: "obsolete" }
      | { status: "retry" | "dead"; nextAttemptAt?: string; category: string },
  ): Promise<boolean>;
  expireExhaustedEventDeliveries(at: string, maxAttempts: number): Promise<number>;
}

export const eventsListRequestSchema = z.object({
  method: z.literal("events/list"),
  params: z.record(z.string(), z.unknown()).optional(),
});
export const eventsSubscribeRequestSchema = z.object({
  method: z.literal("events/subscribe"),
  params: z.object({
    name: z.literal("publication.ready_for_review"),
    arguments: z.record(z.string(), z.unknown()).default({}),
    delivery: z.object({ mode: z.literal("webhook"), url: z.string().url().max(2048), secret: z.string().max(256) }),
    cursor: z.null().optional(),
  }),
});
export const eventsUnsubscribeRequestSchema = z.object({
  method: z.literal("events/unsubscribe"),
  params: z.object({ id: z.string().min(1).max(256) }),
});

export const publicationEventDefinition = {
  name: "publication.ready_for_review",
  description:
    "Una nueva publicación de Instagram de Afterstage tiene preview visual y está lista para revisión editorial.",
  delivery: ["webhook"],
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  payloadSchema: {
    type: "object",
    properties: { publicationId: { type: "string" }, revision: { type: "string" } },
    required: ["publicationId", "revision"],
    additionalProperties: false,
  },
} as const;

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
};

export const subscriptionIdentity = (ownerId: string, callbackUrl: string, name: string, args: unknown): string =>
  `sub_${createHash("sha256")
    .update(canonicalJson([ownerId, callbackUrl, name, args]))
    .digest("hex")}`;

export const parseWebhookSecret = (secret: string): Buffer => {
  if (!secret.startsWith("whsec_")) throw new Error("invalid_secret");
  const encoded = secret.slice(6);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
    throw new Error("invalid_secret");
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length < 24 || decoded.length > 64 || decoded.toString("base64") !== encoded)
    throw new Error("invalid_secret");
  return decoded;
};

const isPublicIp = (value: string): boolean => {
  try {
    if (value.includes(":")) {
      const address = new Address6(value);
      if (address.is4()) return address.to4().isGlobal();
      return (
        address.isGlobal() &&
        !address.isPrivate() &&
        !address.isLoopback() &&
        !address.isLinkLocal() &&
        !address.isTeredo() &&
        !address.is6to4()
      );
    }
    const address = new Address4(value);
    return (
      address.isGlobal() &&
      !address.isPrivate() &&
      !address.isLoopback() &&
      !address.isLinkLocal() &&
      !address.isUnspecified() &&
      !address.isBroadcast() &&
      !address.isCGNAT() &&
      !address.isDocumentation() &&
      !address.isBenchmarking() &&
      !address.isReserved()
    );
  } catch {
    return false;
  }
};

export const validateCallbackUrl = (value: string): URL => {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || !url.hostname)
    throw new Error("invalid_callback_url");
  return url;
};

export const withDeadline = async <T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error("callback_timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export type CallbackResolver = (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;
const defaultCallbackResolver: CallbackResolver = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.flatMap(({ address, family }) => (family === 4 || family === 6 ? [{ address, family }] : []));
};

/** Resolve once and pin the checked public IP; https.request still verifies TLS against the original host. */
export const verifiedCallbackRequest = async (
  urlValue: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs = 5000,
  resolver: CallbackResolver = defaultCallbackResolver,
): Promise<{ status: number; body: string }> => {
  const url = validateCallbackUrl(urlValue);
  let request: ReturnType<typeof httpsRequest> | undefined;
  let expired = false;
  return withDeadline(
    async () => {
      const records = await resolver(url.hostname);
      if (expired) throw new Error("callback_timeout");
      if (!records.length || records.some(({ address }) => !isPublicIp(address)))
        throw new Error("callback_not_public");
      const pinned = records[0]!;
      return new Promise((resolve, reject) => {
        request = httpsRequest(
          {
            protocol: "https:",
            hostname: url.hostname,
            port: url.port || 443,
            path: `${url.pathname}${url.search}`,
            method: "POST",
            headers: { ...headers, "content-length": Buffer.byteLength(body) },
            lookup: (_hostname, options, callback) => {
              if (options && typeof options === "object" && "all" in options && options.all) callback(null, [pinned]);
              else callback(null, pinned.address, pinned.family);
            },
          },
          (response) => {
            let responseBody = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              responseBody += chunk;
              if (Buffer.byteLength(responseBody) > 16_384) request?.destroy(new Error("callback_response_too_large"));
            });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body: responseBody }));
            response.on("error", reject);
          },
        );
        request.on("error", reject);
        request.end(body);
      });
    },
    timeoutMs,
    () => {
      expired = true;
      request?.destroy(new Error("callback_timeout"));
    },
  );
};

export const signedVerificationChallenge = (secret: string, subscriptionId: string) => {
  const key = parseWebhookSecret(secret);
  const challenge = randomBytes(32).toString("base64url");
  const eventId = `msg_verification_${randomBytes(16).toString("hex")}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: "verification", challenge });
  const signature = createHmac("sha256", key).update(`${eventId}.${timestamp}.${body}`).digest("base64");
  return {
    challenge,
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": eventId,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
      "X-MCP-Subscription-Id": subscriptionId,
    },
  };
};

export type CallbackVerifier = (url: string, secret: string, subscriptionId: string) => Promise<void>;
export type EventWebhook = {
  eventId: string;
  name: "publication.ready_for_review";
  timestamp: string;
  data: { publicationId: string; revision: string };
  cursor: null;
};
export type WebhookRequestTransport = (
  url: string,
  body: string,
  headers: Record<string, string>,
) => Promise<{ status: number; body: string }>;

export const sendWebhookEvent = async (
  subscription: Pick<McpEventSubscription, "id" | "callbackUrl" | "secret">,
  event: EventWebhook,
  transport: WebhookRequestTransport = verifiedCallbackRequest,
): Promise<{ accepted: boolean; status: number }> => {
  const key = parseWebhookSecret(subscription.secret);
  const body = JSON.stringify(event);
  if (Buffer.byteLength(body, "utf8") > 256 * 1024) throw new Error("event_too_large");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", key).update(`${event.eventId}.${timestamp}.${body}`).digest("base64");
  const response = await transport(subscription.callbackUrl, body, {
    "content-type": "application/json",
    "webhook-id": event.eventId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`,
    "X-MCP-Subscription-Id": subscription.id,
  });
  if (response.status >= 300 && response.status < 400) throw new Error("callback_redirect_blocked");
  return { accepted: response.status >= 200 && response.status < 300, status: response.status };
};

export const verifyCallbackChallenge: CallbackVerifier = async (url, secret, subscriptionId) => {
  const verification = signedVerificationChallenge(secret, subscriptionId);
  let response: { status: number; body: string };
  try {
    response = await verifiedCallbackRequest(url, verification.body, verification.headers);
  } catch (error) {
    if (error instanceof Error && ["callback_timeout", "callback_not_public"].includes(error.message)) throw error;
    throw new Error("callback_unreachable");
  }
  if (response.status < 200 || response.status >= 300 || !challengeMatches(verification.challenge, response.body))
    throw new Error("challenge_failed");
};

export const challengeMatches = (expected: string, responseText: string): boolean => {
  try {
    const candidate = (JSON.parse(responseText) as { challenge?: unknown }).challenge;
    if (typeof candidate !== "string") return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(candidate);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
};

export const subscriptionExpiresAt = (now = Date.now()): string =>
  new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString();

export const eventDeliveryId = (eventId: string, subscriptionId: string): string =>
  `del_${createHash("sha256").update(`${eventId}:${subscriptionId}`).digest("hex")}`;
