import type { Collection } from "mongodb";
import type { BugReport, BugReportStore } from "../../domain/bug-reports/types.js";

type BugReportDocument = Record<string, unknown> & { _id: string };

export class MongoBugReportStore implements BugReportStore {
  constructor(private readonly collection: Collection<BugReportDocument>) {}

  async init() {
    await this.collection.createIndex({ reporterId: 1, createdAt: -1 });
  }

  async create(report: BugReport) {
    await this.collection.insertOne({ _id: report.id, ...report });
  }

  private fromDocument(document: BugReportDocument): BugReport {
    const { _id, ...report } = document;
    return { ...report, id: _id } as unknown as BugReport;
  }

  async listForReporter(reporterId: string, status: "OPEN" | "RESOLVED" | "ALL" = "OPEN", limit = 20) {
    const query = { reporterId, ...(status === "ALL" ? {} : { status }) };
    const documents = await this.collection.find(query).sort({ createdAt: -1 }).limit(limit).toArray();
    return documents.map((document) => this.fromDocument(document));
  }

  async listAll(status: "OPEN" | "RESOLVED" | "ALL" = "OPEN", limit = 20) {
    const query = status === "ALL" ? {} : { status };
    const documents = await this.collection.find(query).sort({ createdAt: -1 }).limit(limit).toArray();
    return documents.map((document) => this.fromDocument(document));
  }

  async resolve(reportId: string) {
    const resolvedAt = new Date().toISOString();
    const document = await this.collection.findOneAndUpdate(
      { _id: reportId, status: "OPEN" },
      { $set: { status: "RESOLVED", resolvedAt } },
      { returnDocument: "after" },
    );
    return document ? this.fromDocument(document) : undefined;
  }
}
