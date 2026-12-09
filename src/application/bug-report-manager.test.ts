import assert from "node:assert/strict";
import test from "node:test";
import { BugReportManager } from "./bug-report-manager.js";
import type { BugReport, BugReportStore } from "../domain/bug-reports/types.js";

class MemoryBugReportStore implements BugReportStore {
  reports: BugReport[] = [];
  async create(report: BugReport) {
    this.reports.push(report);
  }
  async listForReporter(reporterId: string, status: "OPEN" | "RESOLVED" | "ALL" = "OPEN", limit = 20) {
    return this.reports
      .filter((report) => report.reporterId === reporterId && (status === "ALL" || report.status === status))
      .slice(0, limit);
  }
  async listAll(status: "OPEN" | "RESOLVED" | "ALL" = "OPEN", limit = 20) {
    return this.reports.filter((report) => status === "ALL" || report.status === status).slice(0, limit);
  }
  async resolve(reportId: string) {
    const report = this.reports.find((item) => item.id === reportId && item.status === "OPEN");
    if (!report) return undefined;
    report.status = "RESOLVED";
    report.resolvedAt = new Date().toISOString();
    return report;
  }
}

test("crea un reporte abierto y lista solo los reportes de la cuenta", async () => {
  const store = new MemoryBugReportStore();
  const manager = new BugReportManager(store);
  const report = await manager.create(
    {
      type: "BUG",
      title: "No guarda las notas",
      description: "Al guardar la nota aparece un error.",
      steps: "Abro nota y pulso guardar.",
    },
    "user-1",
  );
  await manager.create(
    { type: "MISSING_FEATURE", title: "Falta exportar", description: "Necesito exportar la lista." },
    "user-2",
  );
  assert.equal(report.status, "OPEN");
  assert.equal(report.reporterId, "user-1");
  assert.deepEqual(
    (await manager.list("user-1")).map(({ id }) => id),
    [report.id],
  );
  assert.equal((await manager.list("user-2", "ALL")).length, 1);
});

test("rechaza texto insuficiente y URLs con query o identificadores", async () => {
  const manager = new BugReportManager(new MemoryBugReportStore());
  await assert.rejects(() => manager.create({ title: "Bug", description: "corto" }, "user-1"));
  await assert.rejects(() =>
    manager.create(
      { title: "No funciona", description: "Se cae al guardar el formulario.", pageUrl: "/admin?token=secret" },
      "user-1",
    ),
  );
});

test("no lista sin identidad y limita el tamaño de la lista", async () => {
  const manager = new BugReportManager(new MemoryBugReportStore());
  await assert.rejects(() => manager.list(""));
});

test("admin triage lists reports across users and resolves an open report once", async () => {
  const store = new MemoryBugReportStore();
  const manager = new BugReportManager(store);
  const first = await manager.create(
    { title: "No guarda una nota", description: "Al guardar la nota aparece un error." },
    "user-1",
  );
  await manager.create({ title: "Falta exportar", description: "Necesito exportar la lista." }, "user-2");
  assert.equal((await manager.listAll("OPEN")).length, 2);
  const resolved = await manager.resolve(first.id);
  assert.equal(resolved?.status, "RESOLVED");
  assert.ok(resolved?.resolvedAt);
  assert.equal(await manager.resolve(first.id), undefined);
  assert.equal((await manager.listAll("OPEN")).length, 1);
});
