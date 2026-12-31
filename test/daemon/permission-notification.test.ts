import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { startDaemon } from "../../src/daemon.ts";
import {
  notificationCommand,
  type OsNotification,
  showOsNotification,
} from "../../src/daemon/os-notification.ts";
import { permissionNotification } from "../../src/daemon/permission-notification.ts";
import { MOCK_ACP, waitForStatus } from "../helpers/worker-test-utils.ts";

const MAX_BODY_CHARACTERS = 200;

/** Runs one worker that asks for a permission, and returns what the user was shown. */
async function notificationsFromAsking(setting: string): Promise<OsNotification[]> {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "telra-note-"));
  const previous = process.env.TELRA_NOTIFICATIONS;
  process.env.TELRA_NOTIFICATIONS = setting;
  const shown: OsNotification[] = [];
  try {
    const daemon = await startDaemon({
      runtimeDir,
      acpCommand: process.execPath,
      acpArgs: [MOCK_ACP],
      sandbox: false,
      notify: (notification) => shown.push(notification),
    });
    try {
      const { worker_id } = await daemon.manager.spawnWorker({
        conversation_id: "conv-note",
        name: "builder",
        prompt: "[ASK_PERMISSION]",
      });
      await waitForStatus(daemon.manager, worker_id, "needs_permission");
      await daemon.manager.closeWorker(worker_id);
    } finally {
      await daemon.close();
    }
  } finally {
    if (previous === undefined) delete process.env.TELRA_NOTIFICATIONS;
    else process.env.TELRA_NOTIFICATIONS = previous;
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
  return shown;
}

describe("a worker that needs permission", () => {
  it("notifies the user once, naming the worker and the request", async () => {
    const shown = await notificationsFromAsking("");
    assert.equal(shown.length, 1);
    assert.equal(shown[0]?.title, "Telra: builder needs permission");
    assert.ok(shown[0]?.body, "the request is summarized");
  });

  it("stays quiet when notifications are turned off", async () => {
    assert.deepEqual(await notificationsFromAsking("0"), []);
  });
});

describe("the notification text", () => {
  it("is one short line however the agent wrote the request", () => {
    const { body } = permissionNotification({
      workerName: "builder",
      requestTitle: `run\n\trm\u0007 ${"x".repeat(500)}`,
    });
    assert.ok(body.startsWith("run rm x"), body);
    assert.equal(Array.from(body).length, MAX_BODY_CHARACTERS);
    assert.ok(body.endsWith("…"));
  });
});

describe("the notification command", () => {
  const hostile: OsNotification = { title: '-t "quoted"', body: "$(boom) <b>&'; end run" };

  it("passes the text to macOS as arguments, never as script", () => {
    const built = notificationCommand("darwin", hostile);
    assert.equal(built?.command, "osascript");
    assert.deepEqual(built?.args.slice(-3), ["--", hostile.body, hostile.title]);
  });

  it("escapes markup for notify-send and ends its options", () => {
    const built = notificationCommand("linux", hostile);
    assert.equal(built?.command, "notify-send");
    assert.deepEqual(built?.args.slice(-3), [
      "--",
      hostile.title,
      "$(boom) &lt;b&gt;&amp;'; end run",
    ]);
  });

  it("passes the text to Windows through the environment", () => {
    const built = notificationCommand("win32", hostile);
    assert.equal(built?.command, "powershell.exe");
    assert.ok(!built?.args.join(" ").includes("boom"));
    assert.deepEqual(built?.env, {
      TELRA_NOTIFICATION_TITLE: hostile.title,
      TELRA_NOTIFICATION_BODY: hostile.body,
    });
  });

  // Only on a CI runner, so that running the tests never notifies a developer.
  const onWindowsRunner = process.platform === "win32" && Boolean(process.env.CI);
  it("runs its Windows script without an error", { skip: !onWindowsRunner }, async () => {
    const built = notificationCommand("win32", hostile);
    assert.ok(built);
    await promisify(execFile)(built.command, built.args, {
      env: { ...process.env, ...built.env },
    });
  });

  it("is absent on other platforms", () => {
    assert.equal(notificationCommand("aix", hostile), undefined);
  });

  it("says which signal ended a notifier", { skip: process.platform === "win32" }, async () => {
    const message = await new Promise<string>((resolve) =>
      showOsNotification(hostile, resolve, {
        command: process.execPath,
        args: ["-e", "process.kill(process.pid, 'SIGTERM')"],
      }),
    );
    assert.match(message, /SIGTERM/);
  });

  it("reports a notifier that cannot run or fails", async () => {
    const report = (command: string, args: string[]) =>
      new Promise<string>((resolve) => showOsNotification(hostile, resolve, { command, args }));
    assert.match(await report("telra-no-such-notifier", []), /notification/);
    assert.match(await report(process.execPath, ["-e", "process.exit(3)"]), /notification/);
  });
});
