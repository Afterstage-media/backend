import { z } from "zod";

export const bugReportInputSchema = z.object({
  type: z.enum(["BUG", "MISSING_FEATURE"]).default("BUG"),
  title: z.string().trim().min(4).max(160),
  description: z.string().trim().min(10).max(4_000),
  steps: z.string().trim().max(3_000).optional(),
  pageUrl: z
    .string()
    .trim()
    .max(240)
    .regex(/^\/(?!\/)[A-Za-z0-9/_:.~-]*$/, "La página debe ser una ruta local sin parámetros.")
    .optional(),
});

export const bugReportStatusSchema = z.enum(["OPEN", "RESOLVED"]);
export type BugReportInput = z.infer<typeof bugReportInputSchema>;
export type BugReport = BugReportInput & {
  id: string;
  reporterId: string;
  status: z.infer<typeof bugReportStatusSchema>;
  createdAt: string;
  resolvedAt: string | null;
};

export interface BugReportStore {
  create(report: BugReport): Promise<void>;
  listForReporter(reporterId: string, status?: "OPEN" | "RESOLVED" | "ALL", limit?: number): Promise<BugReport[]>;
  listAll(status?: "OPEN" | "RESOLVED" | "ALL", limit?: number): Promise<BugReport[]>;
  resolve(reportId: string): Promise<BugReport | undefined>;
}
