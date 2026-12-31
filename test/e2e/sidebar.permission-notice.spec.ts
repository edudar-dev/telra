import { expect, type Page, test } from "@playwright/test";
import {
  makePollPayload,
  PENDING_PERMISSIONS,
  PERMISSION_EVENTS,
  WORKER_AUTH,
  WORKER_DB,
} from "./fixtures.ts";
import { mountSidebar, type ToolCallResponse } from "./host.ts";

const payload = (pending: typeof PENDING_PERMISSIONS) =>
  makePollPayload({
    workers: [WORKER_DB],
    active_worker_id: WORKER_DB.worker_id,
    events: PERMISSION_EVENTS,
    pending_permissions: pending,
    next_seq: 7,
  });

/** A sidebar with one permission card, whose server drops the request once it is answered. */
async function mountPermission(page: Page, resolution: ToolCallResponse = {}) {
  const harness = await mountSidebar(page, { initialPoll: payload(PENDING_PERMISSIONS) });
  harness.setToolHandler((name) => {
    if (name !== "resolve_permission" && name !== "steer_worker") return undefined;
    if (!resolution.isError) harness.setPollHandler(payload([]));
    return resolution;
  });
  return harness;
}

test.describe("Telra sidebar permission notice", () => {
  test("the answered card collapses into a notice in its place, then leaves", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const harness = await mountPermission(page);
    const card = harness.frame.locator("#stream .perm-card");
    const notice = harness.frame.locator("#stream .perm-notice");

    await card.locator(".perm-submit-btn").click();

    await expect(notice).toHaveText("Allowed this time");
    await expect(card).toHaveCount(0);
    // The composer leaves its deny mode once the server drops the request.
    await expect(harness.frame.locator("#steerBtn")).toHaveAttribute("aria-label", "Steer");
    await expect(notice).not.toHaveCSS("animation-name", "none");
    await expect(harness.frame.locator("#toast")).not.toHaveClass(/show/);
    await expect(harness.frame.locator("#toast")).toHaveText("Allowed this time");
    await expect(notice).toHaveCount(0);
    await expect(card).toHaveCount(0);
    harness.assertHealthy();
  });

  test("denying by steering turns the card into the notice too", async ({ page }) => {
    const harness = await mountPermission(page);

    await harness.frame.locator("#promptInput").fill("Print the SQL instead");
    await harness.frame.locator("#promptInput").press("Enter");

    const notice = harness.frame.locator("#stream .perm-notice");
    await expect(notice).toHaveText("Denied & steered");
    await expect(notice).toHaveCSS("animation-name", "none");
    await expect(harness.frame.locator("#toast")).not.toHaveClass(/show/);
    await expect(notice).toHaveCount(0);
    harness.assertHealthy();
  });

  test("a rejected decision keeps the card", async ({ page }) => {
    const harness = await mountPermission(page, {
      isError: true,
      content: [{ type: "text", text: "PERMISSION_NOT_FOUND" }],
    });

    await harness.frame.locator("#stream .perm-submit-btn").click();

    await expect(harness.frame.locator("#errorNotice")).toBeVisible();
    await expect(harness.frame.locator("#stream .perm-card")).toBeVisible();
    await expect(harness.frame.locator("#stream .perm-notice")).toHaveCount(0);
  });

  test("notices keep their places when several requests are answered", async ({ page }) => {
    const requests = ["a", "b", "c"].map((id) => ({
      request_id: `perm-${id}`,
      tool_call_id: `tc-${id}`,
      title: `Run shell command: echo ${id}`,
      options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow" }],
    }));
    const harness = await mountSidebar(page, { initialPoll: payload(requests) });
    let pending = requests;
    harness.setToolHandler((name, args) => {
      if (name !== "resolve_permission") return undefined;
      pending = pending.filter((p) => p.request_id !== args.request_id);
      harness.setPollHandler(payload(pending));
      return {};
    });
    const stream = harness.frame.locator("#stream");
    const entries = stream.locator(".perm-card, .perm-notice");

    await stream.locator(".perm-card").nth(0).locator(".perm-submit-btn").click();
    await expect(stream.locator(".perm-notice")).toHaveCount(1);
    // The next answer must be given against the list the server has already shortened.
    await harness.waitForPollCount(2);
    await stream.locator(".perm-card").nth(0).locator(".perm-skip-btn").click();

    await expect(entries).toHaveText(["Allowed this time", "Skipped", /echo c/]);
  });

  test("a long decision wraps inside its notice", async ({ page }) => {
    const optionId = "proceed_always_and_save_for_every_workspace";
    const harness = await mountSidebar(page, {
      initialPoll: payload([
        {
          request_id: "perm-long",
          tool_call_id: "tc-long",
          title: "Run shell command: npm test",
          // An option of an unknown kind keeps the agent's wording, which can be long.
          options: [{ optionId, kind: "custom" }],
        },
      ]),
    });

    await harness.frame.locator("#stream .perm-submit-btn").click();

    const notice = harness.frame.locator("#stream .perm-notice");
    await expect(notice).toHaveText(optionId);
    const overflow = await notice.evaluate((el) => ({
      x: el.scrollWidth - el.clientWidth,
      y: el.scrollHeight - el.clientHeight,
    }));
    expect(overflow).toEqual({ x: 0, y: 0 });
  });

  test("an answer for a worker no longer shown is an ordinary toast", async ({ page }) => {
    const both = (active: string) =>
      makePollPayload({
        workers: [WORKER_DB, WORKER_AUTH],
        active_worker_id: active,
        pending_permissions: active === WORKER_DB.worker_id ? PENDING_PERMISSIONS : [],
      });
    const harness = await mountSidebar(page, { initialPoll: both(WORKER_DB.worker_id) });
    let reply = (_response: ToolCallResponse) => {};
    const replied = new Promise<ToolCallResponse>((resolve) => {
      reply = resolve;
    });
    harness.setToolHandler((name) => (name === "resolve_permission" ? replied : undefined));

    await harness.frame.locator("#stream .perm-submit-btn").click();
    harness.setPollHandler(both(WORKER_AUTH.worker_id));
    await harness.frame.locator("#switcher .pill-select", { hasText: WORKER_AUTH.name }).click();
    await expect(harness.frame.locator("#stream .perm-card")).toHaveCount(0);
    reply({});

    await expect(harness.frame.locator("#toast")).toHaveClass(/show/);
    await expect(harness.frame.locator("#toast")).toHaveText("Allowed this time");
    await expect(harness.frame.locator("#stream .perm-notice")).toHaveCount(0);
    harness.assertHealthy();
  });

  test("an always-allow or always-reject answer says that it lasts", async ({ page }) => {
    const request = (id: string, kind: string) => ({
      request_id: `perm-${id}`,
      tool_call_id: `tc-${id}`,
      title: `Run shell command: echo ${id}`,
      options: [{ optionId: kind, kind, name: kind }],
    });
    const harness = await mountSidebar(page, {
      initialPoll: payload([request("a", "allow_always"), request("b", "reject_always")]),
    });
    const stream = harness.frame.locator("#stream");

    await stream.locator(".perm-card").nth(0).locator(".perm-submit-btn").click();
    await expect(stream.locator(".perm-notice")).toHaveText(["Always allowed"]);
    await stream.locator(".perm-card").nth(0).locator(".perm-submit-btn").click();
    await expect(stream.locator(".perm-notice")).toHaveText(["Always allowed", "Always rejected"]);
  });
});
