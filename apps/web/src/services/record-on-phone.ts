/**
 * "Phone" in the editor's Record dialog: ask the studio page that embeds this
 * editor to send a notification to the person's phone. They record there and
 * tap Send; the take comes back to this project's Media tab under Recordings
 * (the host listens for it and imports it with `voidspace:add-media-from-url`).
 *
 *   editor → host  { type: 'voidspace:record-on-phone', requestId, script, aspect }
 *   host → editor  { type: 'voidspace:record-on-phone-result', requestId, ok, message? }
 *
 * Mirrors the board recorder's "Record on your phone" (record/protocol.ts).
 * Only an answer from our own origin AND from the parent window is read.
 */

export const PHONE_RESULT_TIMEOUT_MS = 15_000;
export const MAX_PHONE_SCRIPT = 4000;

export const PHONE_SENT_MESSAGE = "Sent. Open the notification on your phone.";
export const PHONE_EXPLAINER =
  "We'll send a notification to your phone. Open it, record, then tap Send — the take appears here under Recordings.";

export interface PhoneResult {
  ok: boolean;
  message?: string;
}

/**
 * True when this editor runs inside the studio page (the only host that can
 * reach a phone) and belongs to the viewer: a collaborator on a shared project
 * would send the take to their own phone, so they don't get the option.
 */
export function canRecordOnPhone(
  win: Pick<Window, "self" | "top" | "location"> = window,
  role: string | undefined = typeof document !== "undefined" ? document.documentElement.dataset.collaborationRole : undefined,
): boolean {
  if (win.self === win.top) return false;
  const shared = new URLSearchParams(win.location.search).has("shared");
  return !shared || role === "owner";
}

/** The host's answer for this request, or null when the message is anything else. */
export function readPhoneResult(data: unknown, requestId: string): PhoneResult | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.type !== "voidspace:record-on-phone-result") return null;
  if (d.requestId !== requestId) return null;
  return {
    ok: d.ok === true,
    ...(typeof d.message === "string" && d.message.trim() ? { message: d.message.trim().slice(0, 300) } : {}),
  };
}

/** Ask the host to send this take to the phone; resolves with its answer or a timeout message. */
export function sendRecordOnPhone(
  args: { script: string; aspect: string },
  opts: { win?: Window; timeoutMs?: number } = {},
): Promise<PhoneResult> {
  const win = opts.win ?? window;
  const requestId = `phone_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    const finish = (r: PhoneResult) => {
      win.removeEventListener("message", onMessage);
      win.clearTimeout(timer);
      resolve(r);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== win.parent || e.origin !== win.location.origin) return;
      const r = readPhoneResult(e.data, requestId);
      if (r) finish(r);
    };
    const timer = win.setTimeout(
      () => finish({ ok: false, message: "The page didn't answer. Try again." }),
      opts.timeoutMs ?? PHONE_RESULT_TIMEOUT_MS,
    );
    win.addEventListener("message", onMessage);
    try {
      win.parent.postMessage(
        {
          type: "voidspace:record-on-phone",
          requestId,
          script: String(args.script ?? "").slice(0, MAX_PHONE_SCRIPT),
          aspect: String(args.aspect ?? ""),
        },
        win.location.origin,
      );
    } catch {
      finish({ ok: false, message: "Couldn't reach your phone. Try again." });
    }
  });
}
