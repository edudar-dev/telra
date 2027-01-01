import { expect, test } from "@playwright/test";
import { mountSidebar } from "./host.ts";

test("Codex follows host tokens and theme changes in the same tab", async ({ page }) => {
  const harness = await mountSidebar(page, {
    host: "codex",
    hostContext: {
      theme: "dark",
      styles: {
        variables: {
          "--color-background-primary": "#111122",
          "--font-sans": "Arial",
          "--font-text-sm-size": "16px",
        },
      },
    },
  });
  const body = harness.frame.locator("body");
  const message = harness.frame.locator("#stream .empty");
  await expect(body).toHaveCSS("background-color", "rgb(17, 17, 34)");
  await expect(body).toHaveCSS("font-family", "Arial");
  await expect(body).toHaveCSS("font-size", "16px");
  await expect(message).toHaveCSS("font-size", "16px");
  await harness.sendNotification("ui/notifications/host-context-changed", {
    theme: "light",
    preset: "Solarized Light",
  });
  await expect(body).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(body).toHaveCSS("font-size", "16px");
  await harness.sendNotification("ui/notifications/host-context-changed", {
    theme: "dark",
    styles: null,
    contrast: "high",
  });
  await expect(body).toHaveCSS("background-color", "rgb(33, 33, 33)");
  await expect(body).toHaveCSS("font-size", "14px");
  await expect(message).toHaveCSS("font-size", "14px");
  await expect(harness.frame.locator("html")).toHaveAttribute("data-contrast", "strong");
  await expect(harness.frame.locator("#telra-web-fonts")).toHaveCount(0);
  harness.assertHealthy();
});
