import { expect, test, type Page } from "@playwright/test";

/** Version trimming and policies, sorting folders by their real size, report mails and saved views (demo). */

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("spo:onboarding", JSON.stringify({ welcome: true, workspace: true })));
});

async function openDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Demo ansehen" }).click();
  await page.getByText("Marketing & Kommunikation").click();
  await expect(page.getByRole("heading", { name: "Übersicht" })).toBeVisible({ timeout: 30_000 });
}

test("old versions are trimmed site-wide and capped from now on", async ({ page }) => {
  test.setTimeout(120_000);
  await openDemo(page);
  await page.getByRole("button", { name: "Optimierungen" }).first().click();
  await page.getByRole("button", { name: /Versionsverlauf/ }).click();

  // an estimate needs the version history of the largest files
  const estimate = page.getByTestId("trim-estimate");
  await estimate.getByRole("button", { name: "Versionsverlauf analysieren" }).click();
  await expect(estimate).toContainText("analysierten Dateien", { timeout: 60_000 });

  // permanently deleting needs an explicit confirmation
  const start = page.getByRole("button", { name: "Kürzen starten" });
  await expect(start).toBeDisabled();
  await page.getByLabel("Ich habe verstanden, dass die Versionen endgültig gelöscht werden").click();
  await start.click();
  await expect(page.getByTestId("trim-running")).toBeVisible();
  await expect(page.getByTestId("trim-done")).toContainText("freigegeben", { timeout: 30_000 });

  // from now on: automatic limits for every library
  await expect(page.getByTestId("policy-current")).toContainText("Höchstens 500 Versionen");
  await page.getByRole("button", { name: "Für die ganze Site übernehmen" }).click();
  await expect(page.getByTestId("policy-current")).toContainText("Automatisch");
  await expect(page.getByText("Auf alle bestehenden Bibliotheken übertragen.")).toBeVisible({ timeout: 15_000 });

  // both recorded like every other action
  await page.getByRole("button", { name: "Verlauf", exact: true }).first().click();
  await expect(page.getByText("Alte Versionen gelöscht")).toBeVisible();
  await expect(page.getByText(/freigegeben · Ganze Site: Automatisch \(empfohlen\)/)).toBeVisible();
  await expect(page.getByText("Versionslimit gesetzt")).toBeVisible();
});

test("old versions of files nobody changes any more are deleted", async ({ page }) => {
  test.setTimeout(120_000);
  await openDemo(page);
  await page.getByRole("button", { name: "Optimierungen" }).first().click();
  await page.getByRole("button", { name: /Versionsverlauf/ }).click();
  const estimate = page.getByTestId("stale-estimate");
  await estimate.getByRole("button", { name: "Versionsverlauf analysieren" }).click();
  await expect(estimate).toContainText("analysierten Dateien", { timeout: 60_000 });

  // into the recycle bin: no confirmation needed, restorable
  await page.getByLabel("Unverändert seit mindestens").fill("365");
  await page.getByRole("button", { name: /^Alte Versionen von .+ Dateien löschen$/ }).click();
  await expect(page.getByText(/Versionen? in den Papierkorb verschoben/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Alte Versionen löschen", exact: true })).toBeDisabled();

  // permanently only after confirming
  await page.getByLabel("Unverändert seit mindestens").fill("30");
  await page.getByRole("radio", { name: "Endgültig löschen" }).click();
  const run = page.getByRole("button", { name: /^Alte Versionen von .+ Dateien löschen$/ });
  await expect(run).toBeDisabled();
  await page.getByLabel("Ich habe verstanden, dass die Versionen endgültig gelöscht werden").last().click();
  await run.click();
  await expect(page.getByText(/endgültig gelöscht$/)).toBeVisible({ timeout: 60_000 });
});

test("folders can be sorted by their size including old versions", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Alle Ordner" }).click();
  const panel = page.getByRole("dialog", { name: "Ordner" });
  await panel.getByRole("button", { name: /^Dokumente öffnen/ }).click();
  const list = panel.getByRole("list", { name: "Unterordner von Dokumente" });
  const firstBefore = await list.getByRole("listitem").first().getByRole("button").first().getAttribute("aria-label");
  await panel.getByRole("button", { name: "Alte Versionen ermitteln" }).click();
  await expect(panel.getByRole("radio", { name: "Inkl. Versionen" })).toHaveAttribute("data-state", "on", { timeout: 30_000 });
  // the folder with the most old versions moves up
  await expect(list.getByRole("listitem").first().getByRole("button").first()).not.toHaveAttribute("aria-label", firstBefore!, { timeout: 30_000 });
  await panel.getByRole("radio", { name: "Nach Dateien" }).click();
  await expect(list.getByRole("listitem").first().getByRole("button").first()).toHaveAttribute("aria-label", firstBefore!);
});

test("the report is sent by mail on a schedule", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Mail-Versand einrichten" }).click();
  const dialog = page.getByRole("dialog", { name: "Bericht per Mail" });
  await dialog.getByLabel("Empfänger").fill("it@contoso, chefin@contoso.de");
  await expect(dialog.getByText("Keine gültige E-Mail-Adresse: it@contoso")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Jetzt senden" })).toBeDisabled();
  await dialog.getByLabel("Empfänger").fill("it@contoso.de, chefin@contoso.de");
  await dialog.getByRole("button", { name: "Jetzt senden" }).click();
  // the PDF is rendered first – that takes a moment
  await expect(dialog.getByText("An it@contoso.de, chefin@contoso.de gesendet.")).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole("button", { name: "Speichern" }).click();

  // listed with the other automations
  await page.getByRole("button", { name: "Regeln", exact: true }).first().click();
  await expect(page.getByText("Bericht · Marketing & Kommunikation")).toBeVisible();
});

test("filter combinations are saved as views", async ({ page }) => {
  await openDemo(page);
  await page.getByRole("button", { name: "Dateien", exact: true }).first().click();
  await page.getByRole("radio", { name: /Videos/ }).click();
  await page.getByRole("button", { name: "Ansicht speichern" }).click();
  const dialog = page.getByRole("dialog", { name: "Ansicht speichern" });
  await expect(dialog.getByLabel("Name")).toHaveValue("Videos");
  await dialog.getByLabel("Name").fill("Alle Videos");
  await dialog.getByRole("button", { name: "Speichern" }).click();

  const views = page.getByRole("group", { name: "Gespeicherte Ansichten" });
  const chip = views.getByRole("button", { name: "Alle Videos", exact: true });
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  // clicking the active view clears the filters, clicking again restores them
  await chip.click();
  await expect(page.getByRole("radio", { name: /^Alle/ })).toHaveAttribute("data-state", "on");
  await chip.click();
  await expect(page.getByRole("radio", { name: /Videos/ })).toHaveAttribute("data-state", "on");
  // kept across reloads
  await page.reload();
  await page.getByRole("button", { name: "Demo ansehen" }).click();
  await page.getByText("Marketing & Kommunikation").click();
  await page.getByRole("button", { name: "Dateien", exact: true }).first().click();
  await expect(page.getByRole("group", { name: "Gespeicherte Ansichten" }).getByRole("button", { name: "Alle Videos", exact: true })).toBeVisible();
});
