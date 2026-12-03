import { describe, expect, it } from "vitest";
import { makeFile, makeScan, MB } from "../../tests/factories";
import { computeInsights, potential } from "./analysis";
import { nextReportRun, reportMailHtml } from "./report-mail";

describe("nextReportRun", () => {
  it("sends weekly on the next Monday at 7", () => {
    // Thursday, 3 Dec 2026
    const next = new Date(nextReportRun("weekly", new Date(2026, 11, 3, 15, 0)));
    expect([next.getDay(), next.getDate(), next.getHours()]).toEqual([1, 7, 7]);
    // on a Monday after 7 the week after
    expect(new Date(nextReportRun("weekly", new Date(2026, 11, 7, 9, 0))).getDate()).toBe(14);
  });

  it("sends monthly on the first at 7", () => {
    const next = new Date(nextReportRun("monthly", new Date(2026, 11, 3)));
    expect([next.getFullYear(), next.getMonth(), next.getDate(), next.getHours()]).toEqual([2027, 0, 1, 7]);
  });
});

describe("reportMailHtml", () => {
  it("summarises the site and escapes names", () => {
    const files = [makeFile({ name: "Film.mp4", category: "video", size: 800 * MB }), makeFile({ name: "~$Notiz.docx", size: 1024 })];
    const scan = makeScan(files, { site: { id: "s", name: "Marketing <Nord>", webUrl: "https://x" } });
    const insights = computeInsights(files, Date.parse(scan.scannedAt));
    const html = reportMailHtml({
      scan,
      insights,
      potential: potential(insights, scan.quota),
      history: [],
      trend: [],
      ai: null,
      generatedAt: new Date("2026-12-07T07:00:00Z"),
      demo: false,
      price: 0.2,
    });
    expect(html).toContain("Marketing &lt;Nord&gt;");
    expect(html).toContain("Große Videos: 800 MB");
    expect(html).toContain("angehängten PDF");
  });
});
