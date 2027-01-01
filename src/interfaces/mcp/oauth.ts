import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Response } from "express";
import type { Collection, Db } from "mongodb";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  AccessDeniedError,
  InvalidGrantError,
  InvalidTokenError,
  InvalidRequestError,
  InvalidScopeError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpEventDelivery, McpEventSubscription, McpEventSubscriptionStore } from "./events.js";
import { encryptSecret, decryptSecret } from "../../infrastructure/security/secret-box.js";
import { userForWorkspace, workspaceId, type Actor, type UserDirectory } from "../http/security.js";

import {
  availableTools,
  canUseScope,
  canUseTool,
  legacyGrantedTools,
  matchesCompleteLegacyCatalogGrant,
  mcpScopes,
  type McpScope,
} from "./policy.js";

export type McpToolGrantPolicy = "scope_derived" | "explicit";
export type McpToolGrantPolicySource =
  "token_metadata" | "legacy_saved_list" | "legacy_scope_derived" | "legacy_full_catalog_snapshot";
export { mcpScopes, mcpScopeRoles, type McpScope } from "./policy.js";

const resolveToolGrantPolicy = (
  stored: Pick<AccessToken, "toolGrantPolicy" | "toolGrantPolicySource" | "grantedTools">,
  actor: Pick<Actor, "roles" | "permissions">,
  scopes: readonly string[],
): { policy: McpToolGrantPolicy; source: McpToolGrantPolicySource } => {
  const originalPolicy = stored.toolGrantPolicy ?? (stored.grantedTools === undefined ? "scope_derived" : "explicit");
  if (stored.toolGrantPolicySource) return { policy: originalPolicy, source: stored.toolGrantPolicySource };
  if (originalPolicy === "explicit" && matchesCompleteLegacyCatalogGrant(actor, scopes, stored.grantedTools))
    return { policy: "scope_derived", source: "legacy_full_catalog_snapshot" };
  if (stored.toolGrantPolicy) return { policy: originalPolicy, source: "token_metadata" };
  return {
    policy: originalPolicy,
    source: stored.grantedTools === undefined ? "legacy_scope_derived" : "legacy_saved_list",
  };
};

type PendingAuthorization = {
  id: string;
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
  approvedUserId?: string;
  approvedAt?: number;
};

type AuthorizationCode = PendingAuthorization & {
  grantedTools?: string[];
  toolGrantPolicy?: McpToolGrantPolicy;
  workspace?: string;
  userId: string;
  codeHash: string;
};

type AccessToken = {
  tokenHash: string;
  grantId?: string;
  clientId: string;
  userId: string;
  scopes: string[];
  grantedTools?: string[];
  toolGrantPolicy?: McpToolGrantPolicy;
  toolGrantPolicySource?: McpToolGrantPolicySource;
  workspace?: string;
  resource?: string;
  issuedAt?: number;
  expiresAt: number;
  revoked?: boolean;
};

type RefreshToken = AccessToken & { tokenHash: string };

type OAuthDocument = Record<string, unknown> & { _id: string };

export type McpAccessGrant = {
  id: string;
  clientId: string;
  userId: string;
  scopes: string[];
  issuedAt?: number;
  expiresAt: number;
};

export interface McpOAuthStore extends McpEventSubscriptionStore {
  getClient(clientId: string): Promise<OAuthClientInformationFull | undefined>;
  registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull>;
  createPendingAuthorization(input: Omit<PendingAuthorization, "id">): Promise<string>;
  getPendingAuthorization(id: string): Promise<PendingAuthorization | undefined>;
  approvePendingAuthorization(id: string, userId: string): Promise<PendingAuthorization | undefined>;
  consumePendingAuthorization(id: string): Promise<PendingAuthorization | undefined>;
  createAuthorizationCode(input: Omit<AuthorizationCode, "id" | "codeHash">): Promise<string>;
  getAuthorizationCode(code: string): Promise<AuthorizationCode | undefined>;
  consumeAuthorizationCode(code: string): Promise<AuthorizationCode | undefined>;
  createAccessToken(input: Omit<AccessToken, "tokenHash">): Promise<string>;
  getAccessToken(token: string): Promise<AccessToken | undefined>;
  createRefreshToken(input: Omit<RefreshToken, "tokenHash">): Promise<string>;
  getRefreshToken(token: string): Promise<RefreshToken | undefined>;
  consumeRefreshToken(token: string): Promise<RefreshToken | undefined>;
  revokeToken(token: string): Promise<void>;
  listAccessGrants(userId: string): Promise<McpAccessGrant[]>;
  revokeAccessGrant(userId: string, grantId: string): Promise<boolean>;
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("base64url");
const opaqueToken = () => randomBytes(32).toString("base64url");
const now = () => Date.now();
const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] ?? character,
  );

export class MongoMcpOAuthStore implements McpOAuthStore, McpEventSubscriptionStore {
  private readonly clients: Collection<OAuthDocument>;
  private readonly pending: Collection<OAuthDocument>;
  private readonly codes: Collection<OAuthDocument>;
  private readonly accessTokens: Collection<OAuthDocument>;
  private readonly refreshTokens: Collection<OAuthDocument>;
  private readonly eventSubscriptions: Collection<OAuthDocument>;
  private readonly eventDeliveries: Collection<OAuthDocument>;

  constructor(db: Db) {
    this.clients = db.collection("mcp_oauth_clients");
    this.pending = db.collection("mcp_oauth_pending");
    this.codes = db.collection("mcp_oauth_codes");
    this.accessTokens = db.collection("mcp_oauth_access_tokens");
    this.refreshTokens = db.collection("mcp_oauth_refresh_tokens");
    this.eventSubscriptions = db.collection("mcp_event_subscriptions");
    this.eventDeliveries = db.collection("mcp_event_deliveries");
  }

  async init(): Promise<void> {
    await Promise.all([
      this.pending.createIndex({ expiresAtAt: 1 }, { expireAfterSeconds: 0 }),
      this.codes.createIndex({ expiresAtAt: 1 }, { expireAfterSeconds: 0 }),
      this.accessTokens.createIndex({ expiresAtAt: 1 }, { expireAfterSeconds: 0 }),
      this.refreshTokens.createIndex({ expiresAtAt: 1 }, { expireAfterSeconds: 0 }),
      this.eventSubscriptions.createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
      this.eventDeliveries.createIndex({ status: 1, nextAttemptAt: 1 }),
    ]);
  }

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const document = await this.clients.findOne({ _id: clientId });
    if (!document) return undefined;
    const { _id: _ignored, ...client } = document;
    return client as unknown as OAuthClientInformationFull;
  }

  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    await this.clients.replaceOne({ _id: client.client_id }, { _id: client.client_id, ...client }, { upsert: true });
    return client;
  }

  async createPendingAuthorization(input: Omit<PendingAuthorization, "id">): Promise<string> {
    const id = randomUUID();
    await this.pending.insertOne({ _id: id, ...input, expiresAtAt: new Date(input.expiresAt) });
    return id;
  }

  async getPendingAuthorization(id: string): Promise<PendingAuthorization | undefined> {
    const document = await this.pending.findOne({ _id: id, expiresAt: { $gt: now() } });
    if (!document) return undefined;
    const { _id: _ignored, ...pending } = document;
    return { id, ...(pending as Omit<PendingAuthorization, "id">) };
  }

  async approvePendingAuthorization(id: string, userId: string): Promise<PendingAuthorization | undefined> {
    const document = await this.pending.findOneAndUpdate(
      {
        _id: id,
        expiresAt: { $gt: now() },
        $or: [{ approvedUserId: { $exists: false } }, { approvedUserId: userId }],
      },
      { $set: { approvedUserId: userId, approvedAt: now() } },
      { returnDocument: "after" },
    );
    if (!document) return undefined;
    const { _id: _ignored, ...pending } = document;
    return { id, ...(pending as Omit<PendingAuthorization, "id">) };
  }

  async consumePendingAuthorization(id: string): Promise<PendingAuthorization | undefined> {
    const document = await this.pending.findOneAndDelete({ _id: id, expiresAt: { $gt: now() } });
    if (!document) return undefined;
    const { _id: _ignored, ...pending } = document;
    return { id, ...(pending as Omit<PendingAuthorization, "id">) };
  }

  async createAuthorizationCode(input: Omit<AuthorizationCode, "id" | "codeHash">): Promise<string> {
    const code = opaqueToken();
    await this.codes.insertOne({
      _id: tokenHash(code),
      ...input,
      codeHash: tokenHash(code),
      expiresAtAt: new Date(input.expiresAt),
    });
    return code;
  }

  async getAuthorizationCode(code: string): Promise<AuthorizationCode | undefined> {
    const document = await this.codes.findOne({ _id: tokenHash(code), expiresAt: { $gt: now() } });
    if (!document) return undefined;
    const { _id: _ignored, ...value } = document;
    return value as unknown as AuthorizationCode;
  }

  async consumeAuthorizationCode(code: string): Promise<AuthorizationCode | undefined> {
    const document = await this.codes.findOneAndDelete({ _id: tokenHash(code), expiresAt: { $gt: now() } });
    if (!document) return undefined;
    const { _id: _ignored, ...value } = document;
    return value as unknown as AuthorizationCode;
  }

  async createAccessToken(input: Omit<AccessToken, "tokenHash">): Promise<string> {
    const token = opaqueToken();
    await this.accessTokens.insertOne({
      _id: tokenHash(token),
      tokenHash: tokenHash(token),
      ...input,
      expiresAtAt: new Date(input.expiresAt),
    });
    return token;
  }

  async getAccessToken(token: string): Promise<AccessToken | undefined> {
    const document = await this.accessTokens.findOne({
      _id: tokenHash(token),
      expiresAt: { $gt: now() },
      revoked: { $ne: true },
    });
    if (!document) return undefined;
    const { _id: _ignored, ...value } = document;
    return value as unknown as AccessToken;
  }

  async createRefreshToken(input: Omit<RefreshToken, "tokenHash">): Promise<string> {
    const token = opaqueToken();
    await this.refreshTokens.insertOne({
      _id: tokenHash(token),
      tokenHash: tokenHash(token),
      ...input,
      expiresAtAt: new Date(input.expiresAt),
    });
    return token;
  }

  async getRefreshToken(token: string): Promise<RefreshToken | undefined> {
    const document = await this.refreshTokens.findOne({
      _id: tokenHash(token),
      expiresAt: { $gt: now() },
      revoked: { $ne: true },
    });
    if (!document) return undefined;
    const { _id: _ignored, ...value } = document;
    return value as unknown as RefreshToken;
  }

  async consumeRefreshToken(token: string): Promise<RefreshToken | undefined> {
    const document = await this.refreshTokens.findOneAndDelete({
      _id: tokenHash(token),
      expiresAt: { $gt: now() },
      revoked: { $ne: true },
    });
    if (!document) return undefined;
    const { _id: _ignored, ...value } = document;
    return value as unknown as RefreshToken;
  }

  async revokeToken(token: string): Promise<void> {
    const hash = tokenHash(token);
    await Promise.all([
      this.accessTokens.updateOne({ _id: hash }, { $set: { revoked: true } }),
      this.refreshTokens.updateOne({ _id: hash }, { $set: { revoked: true } }),
    ]);
  }

  async listAccessGrants(userId: string): Promise<McpAccessGrant[]> {
    const documents = await this.refreshTokens
      .find({ userId, revoked: { $ne: true }, expiresAt: { $gt: now() }, grantId: { $exists: true } })
      .sort({ issuedAt: -1 })
      .toArray();
    return documents.map((document) => ({
      id: String(document.grantId),
      clientId: String(document.clientId),
      userId,
      scopes: Array.isArray(document.scopes) ? document.scopes.map(String) : [],
      ...(typeof document.issuedAt === "number" ? { issuedAt: document.issuedAt } : {}),
      expiresAt: Number(document.expiresAt),
    }));
  }

  async revokeAccessGrant(userId: string, grantId: string): Promise<boolean> {
    const [access, refresh] = await Promise.all([
      this.accessTokens.updateMany({ userId, grantId }, { $set: { revoked: true } }),
      this.refreshTokens.updateMany({ userId, grantId }, { $set: { revoked: true } }),
    ]);
    return access.matchedCount > 0 || refresh.matchedCount > 0;
  }

  async putEventSubscription(subscription: McpEventSubscription): Promise<void> {
    await this.eventSubscriptions.replaceOne(
      { _id: subscription.id, ownerId: subscription.ownerId },
      {
        _id: subscription.id,
        ...subscription,
        secret: encryptSecret(subscription.secret),
        expiresAtDate: new Date(subscription.expiresAt),
      },
      { upsert: true },
    );
  }

  async getEventSubscription(ownerId: string, id: string): Promise<McpEventSubscription | undefined> {
    const doc = await this.eventSubscriptions.findOne({ _id: id, ownerId, expiresAtDate: { $gt: new Date() } });
    if (!doc) return undefined;
    const { _id: _ignored, expiresAtDate: _expiry, ...value } = doc;
    const result = value as unknown as McpEventSubscription & { secret: string };
    return { ...result, secret: decryptSecret(result.secret) };
  }

  async deleteEventSubscription(ownerId: string, id: string): Promise<boolean> {
    const removed = await this.eventSubscriptions.deleteOne({ _id: id, ownerId });
    if (removed.deletedCount !== 1) return false;
    await this.eventDeliveries.updateMany(
      { subscriptionId: id, status: { $in: ["pending", "retry", "in_flight"] } },
      {
        $set: { status: "obsolete", lastErrorCategory: "subscription_removed" },
        $unset: { leaseToken: "", leaseExpiresAt: "" },
      },
    );
    return true;
  }

  async listActiveEventSubscriptions(name: McpEventSubscription["name"], at: string): Promise<McpEventSubscription[]> {
    const expired = await this.eventSubscriptions
      .find({ active: true, expiresAtDate: { $lte: new Date(at) } }, { projection: { _id: 1 } })
      .toArray();
    if (expired.length)
      await this.eventDeliveries.updateMany(
        { subscriptionId: { $in: expired.map(({ _id }) => _id) }, status: { $in: ["pending", "retry", "in_flight"] } },
        {
          $set: { status: "obsolete", lastErrorCategory: "subscription_expired" },
          $unset: { leaseToken: "", leaseExpiresAt: "" },
        },
      );
    const docs = await this.eventSubscriptions
      .find({ name, active: true, expiresAtDate: { $gt: new Date(at) } })
      .toArray();
    return docs.map((doc) => {
      const { _id: _ignored, expiresAtDate: _expiry, ...value } = doc;
      const sub = value as unknown as McpEventSubscription & { secret: string };
      return { ...sub, secret: decryptSecret(sub.secret) };
    });
  }

  async ensureEventDelivery(delivery: McpEventDelivery): Promise<void> {
    await this.eventDeliveries.updateOne(
      { _id: delivery.id },
      { $setOnInsert: { _id: delivery.id, ...delivery } },
      { upsert: true },
    );
  }

  async claimEventDelivery(
    id: string,
    leaseToken: string,
    at: string,
    leaseMs: number,
    maxAttempts: number,
  ): Promise<McpEventDelivery | undefined> {
    const nowDate = new Date(at);
    const result = await this.eventDeliveries.findOneAndUpdate(
      {
        _id: id,
        attempts: { $lt: maxAttempts },
        $or: [
          { status: { $in: ["pending", "retry"] }, nextAttemptAt: { $lte: at } },
          { status: "in_flight", leaseExpiresAt: { $lte: at } },
        ],
      },
      {
        $set: { status: "in_flight", leaseToken, leaseExpiresAt: new Date(nowDate.getTime() + leaseMs).toISOString() },
        $inc: { attempts: 1 },
      } as never,
      { returnDocument: "after" },
    );
    if (!result) return undefined;
    const { _id: _ignored, ...value } = result;
    return value as unknown as McpEventDelivery;
  }

  async finishEventDelivery(
    id: string,
    leaseToken: string,
    outcome:
      | { status: "delivered"; at: string }
      | { status: "obsolete" }
      | { status: "retry" | "dead"; nextAttemptAt?: string; category: string },
  ): Promise<boolean> {
    const set: Record<string, unknown> = { status: outcome.status };
    if (outcome.status === "delivered") set.deliveredAt = outcome.at;
    if (outcome.status === "retry" || outcome.status === "dead") {
      set.lastErrorCategory = outcome.category;
      if (outcome.nextAttemptAt) set.nextAttemptAt = outcome.nextAttemptAt;
    }
    const updated = await this.eventDeliveries.updateOne(
      { _id: id, status: "in_flight", leaseToken },
      { $set: set, $unset: { leaseToken: "", leaseExpiresAt: "" } },
    );
    return updated.matchedCount === 1;
  }

  async expireExhaustedEventDeliveries(at: string, maxAttempts: number): Promise<number> {
    const result = await this.eventDeliveries.updateMany(
      { status: "in_flight", attempts: { $gte: maxAttempts }, leaseExpiresAt: { $lte: at } },
      {
        $set: { status: "dead", lastErrorCategory: "lease_expired_exhausted" },
        $unset: { leaseToken: "", leaseExpiresAt: "" },
      },
    );
    return result.modifiedCount;
  }
}

export class MemoryMcpOAuthStore implements McpOAuthStore, McpEventSubscriptionStore {
  private readonly clients = new Map<string, OAuthClientInformationFull>();
  private readonly pending = new Map<string, PendingAuthorization>();
  private readonly codes = new Map<string, AuthorizationCode>();
  private readonly accessTokens = new Map<string, AccessToken>();
  private readonly refreshTokens = new Map<string, RefreshToken>();
  private readonly eventSubscriptions = new Map<string, McpEventSubscription>();
  private readonly eventDeliveries = new Map<string, McpEventDelivery>();

  async getClient(clientId: string) {
    return this.clients.get(clientId);
  }
  async registerClient(client: OAuthClientInformationFull) {
    this.clients.set(client.client_id, client);
    return client;
  }
  async createPendingAuthorization(input: Omit<PendingAuthorization, "id">) {
    const id = randomUUID();
    this.pending.set(id, { id, ...input });
    return id;
  }
  async getPendingAuthorization(id: string) {
    const value = this.pending.get(id);
    return value && value.expiresAt > now() ? value : undefined;
  }
  async approvePendingAuthorization(id: string, userId: string) {
    const value = this.pending.get(id);
    if (!value || value.expiresAt <= now()) return undefined;
    if (value.approvedUserId && value.approvedUserId !== userId) return undefined;
    value.approvedUserId = userId;
    value.approvedAt = now();
    return value;
  }
  async consumePendingAuthorization(id: string) {
    const value = this.pending.get(id);
    this.pending.delete(id);
    return value && value.expiresAt > now() ? value : undefined;
  }
  async createAuthorizationCode(input: Omit<AuthorizationCode, "id" | "codeHash">) {
    const code = opaqueToken();
    this.codes.set(tokenHash(code), { id: tokenHash(code), codeHash: tokenHash(code), ...input });
    return code;
  }
  async getAuthorizationCode(code: string) {
    const value = this.codes.get(tokenHash(code));
    return value && value.expiresAt > now() ? value : undefined;
  }
  async consumeAuthorizationCode(code: string) {
    const hash = tokenHash(code);
    const value = this.codes.get(hash);
    this.codes.delete(hash);
    return value && value.expiresAt > now() ? value : undefined;
  }
  async createAccessToken(input: Omit<AccessToken, "tokenHash">) {
    const token = opaqueToken();
    this.accessTokens.set(tokenHash(token), { tokenHash: tokenHash(token), ...input });
    return token;
  }
  async getAccessToken(token: string) {
    const value = this.accessTokens.get(tokenHash(token));
    return value && value.expiresAt > now() && !value.revoked ? value : undefined;
  }
  async createRefreshToken(input: Omit<RefreshToken, "tokenHash">) {
    const token = opaqueToken();
    this.refreshTokens.set(tokenHash(token), { tokenHash: tokenHash(token), ...input });
    return token;
  }
  async getRefreshToken(token: string) {
    const value = this.refreshTokens.get(tokenHash(token));
    return value && value.expiresAt > now() && !value.revoked ? value : undefined;
  }
  async consumeRefreshToken(token: string) {
    const hash = tokenHash(token);
    const value = this.refreshTokens.get(hash);
    this.refreshTokens.delete(hash);
    return value && value.expiresAt > now() && !value.revoked ? value : undefined;
  }
  async revokeToken(token: string) {
    const hash = tokenHash(token);
    const access = this.accessTokens.get(hash);
    if (access) access.revoked = true;
    const refresh = this.refreshTokens.get(hash);
    if (refresh) refresh.revoked = true;
  }

  async listAccessGrants(userId: string): Promise<McpAccessGrant[]> {
    return [...this.refreshTokens.values()]
      .filter((value) => value.userId === userId && value.grantId && value.expiresAt > now() && !value.revoked)
      .sort((left, right) => (right.issuedAt ?? 0) - (left.issuedAt ?? 0))
      .map((value) => ({
        id: value.grantId!,
        clientId: value.clientId,
        userId: value.userId,
        scopes: [...value.scopes],
        ...(value.issuedAt !== undefined ? { issuedAt: value.issuedAt } : {}),
        expiresAt: value.expiresAt,
      }));
  }

  async revokeAccessGrant(userId: string, grantId: string): Promise<boolean> {
    let found = false;
    for (const value of [...this.accessTokens.values(), ...this.refreshTokens.values()]) {
      if (value.userId === userId && value.grantId === grantId) {
        value.revoked = true;
        found = true;
      }
    }
    return found;
  }

  async putEventSubscription(subscription: McpEventSubscription): Promise<void> {
    this.eventSubscriptions.set(subscription.id, { ...subscription });
  }

  async getEventSubscription(ownerId: string, id: string): Promise<McpEventSubscription | undefined> {
    const subscription = this.eventSubscriptions.get(id);
    return subscription?.ownerId === ownerId && Date.parse(subscription.expiresAt) > now() ? subscription : undefined;
  }

  async deleteEventSubscription(ownerId: string, id: string): Promise<boolean> {
    const subscription = this.eventSubscriptions.get(id);
    if (subscription?.ownerId !== ownerId) return false;
    this.eventSubscriptions.delete(id);
    for (const delivery of this.eventDeliveries.values()) {
      if (delivery.subscriptionId === id && ["pending", "retry", "in_flight"].includes(delivery.status)) {
        delivery.status = "obsolete";
        delivery.lastErrorCategory = "subscription_removed";
        delete delivery.leaseToken;
        delete delivery.leaseExpiresAt;
      }
    }
    return true;
  }

  async listActiveEventSubscriptions(name: McpEventSubscription["name"], at: string): Promise<McpEventSubscription[]> {
    const expired = [...this.eventSubscriptions.values()].filter((sub) => sub.active && sub.expiresAt <= at);
    for (const subscription of expired) {
      for (const delivery of this.eventDeliveries.values()) {
        if (
          delivery.subscriptionId === subscription.id &&
          ["pending", "retry", "in_flight"].includes(delivery.status)
        ) {
          delivery.status = "obsolete";
          delivery.lastErrorCategory = "subscription_expired";
          delete delivery.leaseToken;
          delete delivery.leaseExpiresAt;
        }
      }
    }
    return [...this.eventSubscriptions.values()].filter((sub) => sub.name === name && sub.active && sub.expiresAt > at);
  }

  async ensureEventDelivery(delivery: McpEventDelivery): Promise<void> {
    if (!this.eventDeliveries.has(delivery.id)) this.eventDeliveries.set(delivery.id, { ...delivery });
  }

  async claimEventDelivery(
    id: string,
    leaseToken: string,
    at: string,
    leaseMs: number,
    maxAttempts: number,
  ): Promise<McpEventDelivery | undefined> {
    const delivery = this.eventDeliveries.get(id);
    if (!delivery || delivery.attempts >= maxAttempts) return undefined;
    const eligible =
      ((delivery.status === "pending" || delivery.status === "retry") && delivery.nextAttemptAt <= at) ||
      (delivery.status === "in_flight" && Boolean(delivery.leaseExpiresAt && delivery.leaseExpiresAt <= at));
    if (!eligible) return undefined;
    delivery.status = "in_flight";
    delivery.attempts += 1;
    delivery.leaseToken = leaseToken;
    delivery.leaseExpiresAt = new Date(Date.parse(at) + leaseMs).toISOString();
    return { ...delivery };
  }

  async finishEventDelivery(
    id: string,
    leaseToken: string,
    outcome:
      | { status: "delivered"; at: string }
      | { status: "obsolete" }
      | { status: "retry" | "dead"; nextAttemptAt?: string; category: string },
  ): Promise<boolean> {
    const delivery = this.eventDeliveries.get(id);
    if (!delivery || delivery.status !== "in_flight" || delivery.leaseToken !== leaseToken) return false;
    delivery.status = outcome.status;
    delete delivery.leaseToken;
    delete delivery.leaseExpiresAt;
    if (outcome.status === "delivered") delivery.deliveredAt = outcome.at;
    if (outcome.status === "retry" || outcome.status === "dead") {
      delivery.lastErrorCategory = outcome.category;
      if (outcome.nextAttemptAt) delivery.nextAttemptAt = outcome.nextAttemptAt;
    }
    return true;
  }

  async expireExhaustedEventDeliveries(at: string, maxAttempts: number): Promise<number> {
    let expired = 0;
    for (const delivery of this.eventDeliveries.values()) {
      if (
        delivery.status === "in_flight" &&
        delivery.attempts >= maxAttempts &&
        delivery.leaseExpiresAt !== undefined &&
        delivery.leaseExpiresAt <= at
      ) {
        delivery.status = "dead";
        delivery.lastErrorCategory = "lease_expired_exhausted";
        delete delivery.leaseToken;
        delete delivery.leaseExpiresAt;
        expired += 1;
      }
    }
    return expired;
  }
}

type McpOAuthOptions = {
  store: McpOAuthStore;
  users: UserDirectory;
  resourceUrl: URL;
  issuerUrl: URL;
};

const scopeLabel = (scope: string) =>
  ({
    "capabilities:role-derived": "Todas las capacidades que tu rol y permisos actuales autorizan; se actualiza con los cambios de rol",
    "notes:read": "Leer notas",
    "notes:write": "Crear y modificar notas",
    "agenda:read": "Leer agenda y coberturas",
    "agenda:write": "Crear y gestionar agenda",
    "directory:read": "Leer directorio editorial",
    "directory:write": "Crear y modificar directorio editorial",
    "replacements:read": "Leer búsquedas de reemplazo",
    "voice:read": "Consultar voz editorial de noteros",
    "voice:write": "Modificar voz editorial de noteros",
    "mail:read": "Leer conversaciones de correo",
    "mail:write": "Administrar rutas y remitentes de correo",
    "mail:reply": "Responder conversaciones de correo",
    "platform:read": "Leer operaciones de plataforma",
    "platform:write": "Gestionar operaciones de plataforma",
    "instagram:publish": "Publicar y recompartir en Instagram",
    "instagram:delete": "Retirar publicaciones de Instagram",
    "instagram:metrics": "Consultar métricas de Instagram",
  })[scope] ?? scope;

export class McpOAuthProvider implements OAuthServerProvider {
  readonly clientsStore = {
    getClient: (clientId: string) => this.store.getClient(clientId),
    registerClient: (client: OAuthClientInformationFull) => this.store.registerClient(client),
  };

  constructor(private readonly options: McpOAuthOptions) {}

  private get store() {
    return this.options.store;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, response: Response): Promise<void> {
    if (params.resource && params.resource.href !== this.options.resourceUrl.href) {
      throw new InvalidRequestError("El recurso solicitado no corresponde a Afterstage");
    }
    const unsupported = params.scopes?.filter((scope) => !mcpScopes.includes(scope as McpScope)) ?? [];
    if (unsupported.length) throw new InvalidScopeError(`Scopes no soportados: ${unsupported.join(", ")}`);
    const scopes = params.scopes?.length ? params.scopes : [...mcpScopes];
    const requestId = await this.store.createPendingAuthorization({
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      ...(params.state ? { state: params.state } : {}),
      codeChallenge: params.codeChallenge,
      scopes,
      ...(params.resource ? { resource: params.resource.href } : { resource: this.options.resourceUrl.href }),
      expiresAt: now() + 10 * 60_000,
    });
    const scopeList = scopes
      .map((scope) => `<li>${escapeHtml(scopeLabel(scope))} <code>${escapeHtml(scope)}</code></li>`)
      .join("");
    const sessionActor = response.locals.afterstageActor as Actor | undefined;
    const sessionBlock = sessionActor
      ? `<p>Sesión iniciada en Afterstage. La contraseña no se comparte con esta conexión.</p><form method="post" action="/oauth/approve"><input type="hidden" name="request_id" value="${escapeHtml(requestId)}"><button type="submit">Autorizar conexión</button></form>`
      : `<p>Para continuar, iniciá sesión en Afterstage en otra pestaña y luego volvé a esta pantalla.</p><p><a href="/colaborador" target="_blank" rel="noreferrer">Abrir Afterstage e iniciar sesión</a></p><form method="post" action="/oauth/approve"><input type="hidden" name="request_id" value="${escapeHtml(requestId)}"><button type="submit">Ya inicié sesión, continuar</button></form>`;
    response
      .set("Cache-Control", "no-store")
      .type("html")
      .send(
        `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar Afterstage</title><style>body{font:16px system-ui;background:#f4f0e8;color:#171717;margin:0;padding:32px}.card{background:#fff;border:2px solid #171717;max-width:560px;margin:8vh auto;padding:32px;box-shadow:8px 8px #c7f36a}h1{font-size:42px;letter-spacing:-.06em;margin-top:0}a{color:#171717;font-weight:700}button{background:#171717;color:#fff;border:0;font:inherit;font-weight:700;margin-top:24px;padding:13px 18px;width:100%}button:disabled{cursor:wait;opacity:.7}small{color:#57534e}code{font-size:.8em}</style><main class="card"><h1>Conectar Afterstage</h1><p><strong>${escapeHtml(client.client_name ?? "Una aplicación")}</strong> quiere trabajar con tu cuenta.</p><ul>${scopeList}</ul><small>El acceso queda limitado a estos permisos y puede revocarse.</small>${sessionBlock.replace('<form method="post" action="/oauth/approve">', '<form method="post" action="/oauth/approve" onsubmit="const button=this.querySelector(\'button[type=submit]\'); if(button.disabled) return false; button.disabled=true; button.textContent=\'Autorizando…\';">')}</main></html>`,
      );
  }

  async approveAuthorization(requestId: string, userId: string, response: Response): Promise<void> {
    response.set("Cache-Control", "no-store");
    const request = await this.store.getPendingAuthorization(requestId);
    if (!request) throw new InvalidGrantError("La solicitud OAuth expiró o ya fue utilizada");
    const user = userForWorkspace(await this.options.users.findActiveUser(userId));
    if (!user || user.active === false) throw new AccessDeniedError("La sesión de Afterstage no es válida");
    const deniedScope = request.scopes.find((scope) => {
      return !canUseScope(user, scope);
    });
    if (deniedScope) throw new AccessDeniedError(`Tu usuario no tiene permiso para el scope ${deniedScope}`);
    const approved = await this.store.approvePendingAuthorization(requestId, user.id);
    if (!approved) throw new InvalidGrantError("La solicitud OAuth expiró o fue autorizada por otra cuenta");
    const code = await this.store.createAuthorizationCode({
      clientId: approved.clientId,
      redirectUri: approved.redirectUri,
      ...(approved.state ? { state: approved.state } : {}),
      codeChallenge: approved.codeChallenge,
      scopes: approved.scopes,
      ...(approved.resource ? { resource: approved.resource } : {}),
      expiresAt: approved.expiresAt,
      userId: user.id,
      grantedTools: availableTools(user, approved.scopes),
      toolGrantPolicy: "scope_derived",
      workspace: workspaceId(),
    });
    const redirect = new URL(approved.redirectUri);
    redirect.searchParams.set("code", code);
    if (approved.state) redirect.searchParams.set("state", approved.state);
    redirect.searchParams.set("iss", this.options.issuerUrl.href);
    if (redirect.hostname === "127.0.0.1" || redirect.hostname === "localhost") {
      response
        .type("html")
        .send(
          `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Afterstage autorizado</title><style>body{font:16px system-ui;background:#f4f0e8;color:#171717;margin:0;padding:32px}.card{background:#fff;border:2px solid #171717;max-width:720px;margin:8vh auto;padding:32px;box-shadow:8px 8px #c7f36a}h1{margin-top:0}textarea{box-sizing:border-box;width:100%;min-height:120px;border:1px solid #171717;padding:12px;font:13px ui-monospace,monospace}a{display:inline-block;background:#171717;color:#fff;text-decoration:none;padding:13px 18px;margin-top:16px}small{color:#57534e}</style><main class="card"><h1>Afterstage autorizado</h1><p>Copiá esta URL completa y pegala en el prompt de Codex para terminar la conexión:</p><textarea readonly>${escapeHtml(redirect.href)}</textarea><p><a href="${escapeHtml(redirect.href)}">Abrir retorno local</a></p><small>El código es temporal y se puede usar una sola vez.</small></main></html>`,
        );
      return;
    }
    response
      .status(200)
      .type("html")
      .send(
        `<!doctype html><html lang="es"><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapeHtml(redirect.href)}"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Afterstage autorizado</title><style>body{font:16px system-ui;background:#f4f0e8;color:#171717;margin:0;padding:32px}.card{background:#fff;border:2px solid #171717;max-width:720px;margin:8vh auto;padding:32px;box-shadow:8px 8px #c7f36a}h1{margin-top:0}a{display:inline-block;background:#171717;color:#fff;text-decoration:none;padding:13px 18px;margin-top:16px}small{color:#57534e}</style><main class="card"><h1>Afterstage autorizado</h1><p>Redirigiendo a ChatGPT para completar la conexión…</p><p><a href="${escapeHtml(redirect.href)}">Continuar a ChatGPT</a></p><small>El código es temporal y se puede usar una sola vez.</small></main></html>`,
      );
  }

  async challengeForAuthorizationCode(_client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const code = await this.store.getAuthorizationCode(authorizationCode);
    if (!code) throw new InvalidGrantError("El código de autorización no es válido");
    return code.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const code = await this.store.getAuthorizationCode(authorizationCode);
    if (
      !code ||
      code.clientId !== client.client_id ||
      code.resource !== this.options.resourceUrl.href ||
      (code.workspace ?? "afterstage") !== workspaceId()
    )
      throw new InvalidGrantError("El código de autorización no es válido");
    if (redirectUri && redirectUri !== code.redirectUri) throw new InvalidGrantError("redirect_uri no coincide");
    if (resource && resource.href !== code.resource) throw new InvalidGrantError("resource no coincide");
    const consumed = await this.store.consumeAuthorizationCode(authorizationCode);
    if (!consumed) throw new InvalidGrantError("El código de autorización ya fue utilizado");
    return this.issueTokens(
      client.client_id,
      consumed.userId,
      consumed.scopes,
      consumed.resource,
      undefined,
      consumed.grantedTools ?? [],
      consumed.toolGrantPolicy ?? (consumed.grantedTools === undefined ? "scope_derived" : "explicit"),
      consumed.toolGrantPolicy
        ? "token_metadata"
        : consumed.grantedTools === undefined
          ? "legacy_scope_derived"
          : "legacy_saved_list",
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const stored = await this.store.getRefreshToken(refreshToken);
    if (
      !stored ||
      stored.clientId !== client.client_id ||
      stored.resource !== this.options.resourceUrl.href ||
      (stored.workspace ?? "afterstage") !== workspaceId()
    )
      throw new InvalidGrantError("El refresh token no es válido");
    if (resource && resource.href !== stored.resource) throw new InvalidGrantError("resource no coincide");
    const granted = scopes ?? stored.scopes;
    if (granted.some((scope) => !stored.scopes.includes(scope)))
      throw new InvalidScopeError("No se puede ampliar el scope");
    const consumed = await this.store.consumeRefreshToken(refreshToken);
    if (!consumed) throw new InvalidGrantError("El refresh token ya fue utilizado");
    const user = userForWorkspace(await this.options.users.findActiveUser(stored.userId));
    if (!user || user.active === false) throw new InvalidGrantError("El usuario ya no está activo");
    const deniedScope = stored.scopes.find((scope) => {
      return !canUseScope(user, scope);
    });
    if (deniedScope) throw new InvalidGrantError(`El usuario ya no tiene permiso para el scope ${deniedScope}`);
    const resolvedGrant = resolveToolGrantPolicy(stored, user, stored.scopes);
    const toolGrantPolicy = resolvedGrant.policy;
    const grantedTools =
      toolGrantPolicy === "scope_derived"
        ? availableTools(user, granted)
        : (stored.grantedTools ?? legacyGrantedTools(user, stored.scopes)).filter((name) =>
            canUseTool(user, granted, name, stored.grantedTools ?? legacyGrantedTools(user, stored.scopes)),
          );
    return this.issueTokens(
      client.client_id,
      user.id,
      granted,
      stored.resource,
      stored.grantId,
      grantedTools,
      toolGrantPolicy,
      resolvedGrant.source,
    );
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const stored = await this.store.getAccessToken(token);
    if (
      !stored ||
      stored.resource !== this.options.resourceUrl.href ||
      (stored.workspace ?? "afterstage") !== workspaceId()
    )
      throw new InvalidTokenError("El access token no es válido");
    const user = userForWorkspace(await this.options.users.findActiveUser(stored.userId));
    if (!user || user.active === false) throw new InvalidTokenError("El usuario ya no está activo");
    const resolvedGrant = resolveToolGrantPolicy(stored, user, stored.scopes);
    const toolGrantPolicy = resolvedGrant.policy;
    const grantedTools =
      toolGrantPolicy === "scope_derived"
        ? availableTools(user, stored.scopes)
        : (stored.grantedTools ?? legacyGrantedTools(user, stored.scopes)).filter((name) =>
            canUseTool(user, stored.scopes, name, stored.grantedTools ?? legacyGrantedTools(user, stored.scopes)),
          );
    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: Math.floor(stored.expiresAt / 1000),
      resource: stored.resource ? new URL(stored.resource) : undefined,
      extra: {
        userId: user.id,
        roles: user.roles,
        permissions: user.permissions,
        grantedTools,
        toolGrantPolicy,
        toolGrantPolicySource: resolvedGrant.source,
      },
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.store.revokeToken(request.token);
  }

  private async issueTokens(
    clientId: string,
    userId: string,
    scopes: string[],
    resource?: string,
    grantId: string = randomUUID(),
    grantedTools: string[] = [],
    toolGrantPolicy: McpToolGrantPolicy = "explicit",
    toolGrantPolicySource: McpToolGrantPolicySource = "token_metadata",
  ): Promise<OAuthTokens> {
    const expiresIn = 3600;
    const issuedAt = now();
    const accessToken = await this.store.createAccessToken({
      grantId,
      clientId,
      userId,
      scopes,
      grantedTools,
      toolGrantPolicy,
      toolGrantPolicySource,
      workspace: workspaceId(),
      ...(resource ? { resource } : {}),
      issuedAt,
      expiresAt: issuedAt + expiresIn * 1000,
    });
    const refreshToken = await this.store.createRefreshToken({
      grantId,
      clientId,
      userId,
      scopes,
      grantedTools,
      toolGrantPolicy,
      toolGrantPolicySource,
      workspace: workspaceId(),
      ...(resource ? { resource } : {}),
      issuedAt,
      expiresAt: issuedAt + 30 * 24 * 60 * 60_000,
    });
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "bearer",
      expires_in: expiresIn,
      scope: scopes.join(" "),
    };
  }
}
