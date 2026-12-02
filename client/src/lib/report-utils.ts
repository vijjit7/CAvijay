/**
 * Negative-decision reports are not scored: they show no score and are
 * excluded from every quality / comprehensive-score average.
 */
export const isNegativeReport = (report: any): boolean =>
  String(report?.decision?.status ?? "").trim().toLowerCase() === "negative";

/** Reports that count toward quality / comprehensive-score calculations. */
export const scorableReports = <T>(reports: T[]): T[] =>
  reports.filter((r) => !isNegativeReport(r));
