import { randomUUID } from "node:crypto";
import { bugReportInputSchema, type BugReport, type BugReportStore } from "../domain/bug-reports/types.js";

export class BugReportManager {
  constructor(private readonly store: BugReportStore) {}

  async create(input: unknown, reporterId: string): Promise<BugReport> {
    if (!reporterId) throw new Error("Iniciá sesión para enviar un reporte.");
    const parsed = bugReportInputSchema.parse(input);
    const report: BugReport = {
      ...parsed,
      id: randomUUID(),
      reporterId,
      status: "OPEN",
      createdAt: new Date().toISOString(),
      resolvedAt: null,
    };
    await this.store.create(report);
    return report;
  }

  async list(reporterId: string, status: "OPEN" | "RESOLVED" | "ALL" = "OPEN", limit = 20) {
    if (!reporterId) throw new Error("Iniciá sesión para ver tus reportes.");
    const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 50);
    return this.store.listForReporter(reporterId, status, boundedLimit);
  }

  async listAll(status: "OPEN" | "RESOLVED" | "ALL" = "OPEN", limit = 20) {
    const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 50);
    return this.store.listAll(status, boundedLimit);
  }

  async resolve(reportId: string) {
    if (!reportId || reportId.length > 100) throw new Error("El identificador del reporte no es válido.");
    return this.store.resolve(reportId);
  }
}
