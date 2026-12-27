import type { Collection, Db } from "mongodb";
import { decryptSecret, encryptSecret } from "../security/secret-box.js";

export type InstagramConnectionCredentials = {
  accountId: string;
  username: string;
  accessToken: string;
  expiresAt: string | null;
  scopes: string[];
  apiHost?: "facebook" | "instagram";
  accessTokenType?: "instagram_user" | "facebook_user" | "facebook_page";
  deletionAuthorization?: InstagramDeletionAuthorizationCredentials;
};

export type InstagramDeletionAuthorizationCredentials = {
  /** Canonical connection ID from Instagram Login. */
  accountId: string;
  /** Instagram Professional Account ID returned by Facebook Login Page discovery. */
  providerAccountId?: string;
  username: string;
  facebookUserId: string;
  accessToken: string;
  expiresAt: string | null;
  scopes: string[];
  authorizedByUserId: string;
  authorizedAt: string;
};

export type InstagramDeletionAuthorizationView = Pick<
  InstagramDeletionAuthorizationCredentials,
  "accountId" | "expiresAt" | "scopes" | "authorizedByUserId" | "authorizedAt"
> & { configured: true };

export type InstagramConnectionView = {
  accountId: string;
  username: string;
  expiresAt: string | null;
  scopes: string[];
  connectedAt: string;
  updatedAt: string;
  apiHost: "facebook" | "instagram";
  accessTokenType?: "instagram_user" | "facebook_user" | "facebook_page";
  deletionAuthorization?: InstagramDeletionAuthorizationView;
};

type InstagramConnectionRecord = Omit<InstagramConnectionView, "deletionAuthorization"> & {
  _id: string;
  accessTokenEncrypted: string;
  connectedByUserId: string;
  apiHost?: "facebook" | "instagram";
  accessTokenType?: "instagram_user" | "facebook_user" | "facebook_page";
  deletionAuthorizationEncrypted?: string;
  deletionAuthorization?: Omit<InstagramDeletionAuthorizationCredentials, "accessToken">;
};

export type InstagramConnectionInput = {
  accountId: string;
  username: string;
  accessToken: string;
  expiresAt: string | null;
  scopes: string[];
  connectedByUserId: string;
  apiHost?: "facebook" | "instagram";
  accessTokenType?: "instagram_user" | "facebook_user" | "facebook_page";
};

export type InstagramConnectionStore = {
  init(): Promise<void>;
  list(): Promise<InstagramConnectionView[]>;
  getDefault(): Promise<InstagramConnectionCredentials | undefined>;
  updateAccessToken(accountId: string, accessToken: string, expiresAt: string): Promise<void>;
  upsert(input: InstagramConnectionInput): Promise<InstagramConnectionView>;
  remove(accountId: string): Promise<boolean>;
  getDeletionAuthorization(accountId: string): Promise<InstagramDeletionAuthorizationCredentials | undefined>;
  setDeletionAuthorization(input: InstagramDeletionAuthorizationCredentials): Promise<void>;
};

const viewOf = (record: InstagramConnectionRecord): InstagramConnectionView => ({
  accountId: record.accountId,
  username: record.username,
  expiresAt: record.expiresAt,
  scopes: record.scopes,
  connectedAt: record.connectedAt,
  updatedAt: record.updatedAt,
  apiHost: record.apiHost ?? "instagram",
  accessTokenType: record.accessTokenType ?? (record.apiHost === "facebook" ? "facebook_page" : "instagram_user"),
  ...(record.deletionAuthorization
    ? {
        deletionAuthorization: {
          accountId: record.deletionAuthorization.accountId,
          expiresAt: record.deletionAuthorization.expiresAt,
          scopes: record.deletionAuthorization.scopes,
          authorizedByUserId: record.deletionAuthorization.authorizedByUserId,
          authorizedAt: record.deletionAuthorization.authorizedAt,
          configured: true as const,
        },
      }
    : {}),
});

export class MongoInstagramConnectionStore implements InstagramConnectionStore {
  constructor(private readonly collection: Collection<InstagramConnectionRecord>) {}

  async init(): Promise<void> {
    await this.collection.createIndex({ accountId: 1 }, { unique: true });
    await this.collection.createIndex({ updatedAt: -1 });
  }

  async list(): Promise<InstagramConnectionView[]> {
    const records = await this.collection.find({}).sort({ updatedAt: -1 }).toArray();
    return records.map(viewOf);
  }

  async getDefault(): Promise<InstagramConnectionCredentials | undefined> {
    const preferredId = process.env.META_INSTAGRAM_ACCOUNT_ID;
    const record = preferredId
      ? await this.collection.findOne({ accountId: preferredId })
      : await this.collection.findOne({}, { sort: { updatedAt: -1 } });
    if (!record) return undefined;
    return {
      accountId: record.accountId,
      username: record.username,
      accessToken: decryptSecret(record.accessTokenEncrypted),
      expiresAt: record.expiresAt,
      scopes: record.scopes,
      apiHost: record.apiHost ?? "instagram",
      accessTokenType: record.accessTokenType ?? (record.apiHost === "facebook" ? "facebook_page" : "instagram_user"),
      ...(record.deletionAuthorization && record.deletionAuthorizationEncrypted
        ? {
            deletionAuthorization: {
              ...record.deletionAuthorization,
              accessToken: decryptSecret(record.deletionAuthorizationEncrypted),
            },
          }
        : {}),
    };
  }

  async updateAccessToken(accountId: string, accessToken: string, expiresAt: string): Promise<void> {
    const result = await this.collection.updateOne(
      { accountId },
      { $set: { accessTokenEncrypted: encryptSecret(accessToken), expiresAt, updatedAt: new Date().toISOString() } },
    );
    if (!result.matchedCount) throw new Error("La conexión de Instagram no está disponible para actualizar el token");
  }

  async upsert(input: InstagramConnectionInput): Promise<InstagramConnectionView> {
    const now = new Date().toISOString();
    const existing = await this.collection.findOne({ accountId: input.accountId });
    const record: InstagramConnectionRecord = {
      _id: existing?._id ?? input.accountId,
      accountId: input.accountId,
      username: input.username,
      accessTokenEncrypted: encryptSecret(input.accessToken),
      expiresAt: input.expiresAt,
      scopes: [...new Set(input.scopes)].sort(),
      apiHost: input.apiHost ?? "instagram",
      accessTokenType: input.accessTokenType ?? (input.apiHost === "facebook" ? "facebook_page" : "instagram_user"),
      ...(existing?.deletionAuthorization ? { deletionAuthorization: existing.deletionAuthorization } : {}),
      ...(existing?.deletionAuthorizationEncrypted
        ? { deletionAuthorizationEncrypted: existing.deletionAuthorizationEncrypted }
        : {}),
      connectedAt: existing?.connectedAt ?? now,
      updatedAt: now,
      connectedByUserId: input.connectedByUserId,
    };
    await this.collection.replaceOne({ _id: record._id }, record, { upsert: true });
    return viewOf(record);
  }

  async remove(accountId: string): Promise<boolean> {
    return (await this.collection.deleteOne({ accountId })).deletedCount === 1;
  }

  async getDeletionAuthorization(accountId: string): Promise<InstagramDeletionAuthorizationCredentials | undefined> {
    const record = await this.collection.findOne({ accountId });
    if (!record?.deletionAuthorization || !record.deletionAuthorizationEncrypted) return undefined;
    return {
      ...record.deletionAuthorization,
      accessToken: decryptSecret(record.deletionAuthorizationEncrypted),
    };
  }

  async setDeletionAuthorization(input: InstagramDeletionAuthorizationCredentials): Promise<void> {
    const { accessToken, ...metadata } = input;
    const result = await this.collection.updateOne(
      { accountId: input.accountId },
      {
        $set: {
          deletionAuthorization: metadata,
          deletionAuthorizationEncrypted: encryptSecret(accessToken),
          updatedAt: new Date().toISOString(),
        },
      },
    );
    if (!result.matchedCount) throw new Error("La cuenta de Instagram vinculada ya no está disponible");
  }
}

export const createInstagramConnectionStore = (db: Db): MongoInstagramConnectionStore =>
  new MongoInstagramConnectionStore(db.collection<InstagramConnectionRecord>("instagram_connections"));
