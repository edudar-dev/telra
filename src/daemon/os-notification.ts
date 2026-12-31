// Showing a message through the operating system's own notification service.

import { execFile } from "node:child_process";

export interface OsNotification {
  title: string;
  body: string;
}

export interface NotificationCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

const NOTIFIER_TIMEOUT_MS = 10_000;

const APPLESCRIPT = [
  "on run argv",
  "display notification (item 1 of argv) with title (item 2 of argv)",
  "end run",
];

// A toast has to name a registered application, and Windows PowerShell is always one.
const WINDOWS_TOAST_SCRIPT = `
$ErrorActionPreference = 'Stop'
$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$template = [Windows.UI.Notifications.ToastTemplateType]::ToastText02
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($template)
$text = $xml.GetElementsByTagName('text')
$null = $text.Item(0).AppendChild($xml.CreateTextNode($env:TELRA_NOTIFICATION_TITLE))
$null = $text.Item(1).AppendChild($xml.CreateTextNode($env:TELRA_NOTIFICATION_BODY))
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)
`;

/** Notification servers may read the body as markup. */
function escapeMarkup(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The command that shows `notification`, or undefined where none is known. The text is
 * an agent's, so it only ever travels as an argument or a variable, never as script.
 */
export function notificationCommand(
  platform: NodeJS.Platform,
  { title, body }: OsNotification,
): NotificationCommand | undefined {
  switch (platform) {
    case "darwin":
      return {
        command: "osascript",
        args: [...APPLESCRIPT.flatMap((line) => ["-e", line]), "--", body, title],
      };
    case "linux":
      return {
        command: "notify-send",
        args: ["--app-name=Telra", "--", title, escapeMarkup(body)],
      };
    case "win32":
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOAST_SCRIPT],
        env: { TELRA_NOTIFICATION_TITLE: title, TELRA_NOTIFICATION_BODY: body },
      };
    default:
      return undefined;
  }
}

/** Shows `notification` without waiting; a failure goes to `report`. */
export function showOsNotification(
  notification: OsNotification,
  report: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
  command = notificationCommand(process.platform, notification),
): void {
  if (!command) return;
  execFile(
    command.command,
    command.args,
    { env: { ...process.env, ...command.env }, timeout: NOTIFIER_TIMEOUT_MS, windowsHide: true },
    (error) => {
      // Only the code: the message repeats the arguments, and so the request.
      if (!error) return;
      // A timeout leaves no exit code, only the signal that ended the notifier.
      report(`Could not show a notification: ${command.command} (${error.code ?? error.signal})`);
    },
  );
}
