import { runMessage, runNews, tallyRun } from "@/domain/run-notify";
import type { PushSubscriptionRow, RunNotificationWorker } from "@/data/run-notifications";
import type { GenerationLogger } from "./log";

/**
 * The worker's side of run notifications (docs/run-notifications.md). Every `everyMs` it looks at the open runs:
 * a finished one gets one email and one push per device, once (claimed first, so two workers never both send); one
 * where nothing has moved for a long while gets a short "seems stuck" message. A new device gets "notifications are
 * on" so the creator sees at once that it works. Nothing here ever stops the worker: every failure is logged and kept
 * on the run's outcome.
 */
export interface Email {
  to: string;
  subject: string;
  text: string;
}
export interface Push {
  title: string;
  body: string;
  url: string;
}
export interface Senders {
  /** null: no email service configured (the run says so) */
  email: ((m: Email) => Promise<void>) | null;
  /** null: no push keys configured. Throws PushGone when the device no longer exists. */
  push: ((to: PushSubscriptionRow, m: Push) => Promise<void>) | null;
}
export class PushGone extends Error {}

/** A run told about after its last clip finished, never left half-told: a claim older than this is closed. */
const LOST_CLAIM_MS = 10 * 60_000;

export class RunNotifier {
  private last = 0;
  private busy = false;
  constructor(
    private readonly store: RunNotificationWorker,
    private readonly senders: Senders,
    private readonly log: GenerationLogger,
    private readonly everyMs = 30_000,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** called from the worker's loop: does its round at most every `everyMs`, one round at a time */
  async maybeCheck(): Promise<void> {
    const t = this.now().getTime();
    if (this.busy || t - this.last < this.everyMs) return;
    this.busy = true;
    this.last = t;
    try {
      await this.check();
    } catch (err) {
      this.log.warn({ event: "run_notify_round_failed", note: (err as Error).message });
    } finally {
      this.busy = false;
    }
  }

  async check(): Promise<void> {
    if (!this.senders.email && !this.senders.push) return;
    const now = this.now();
    const at = now.toISOString();
    for (const sub of await this.store.newPushes(20)) {
      if (!this.senders.push || !(await this.store.claimWelcome(sub.id, at))) continue;
      await this.sendPush(sub, {
        title: "Prism Studio",
        body: "Notifications are on for this device. You'll hear when a long run finishes.",
        url: "/",
      });
    }
    for (const run of await this.store.openRuns(50)) {
      if (run.finishedAt) {
        // claimed by a worker that stopped before telling: closed, never sent twice
        if (now.getTime() - Date.parse(run.finishedAt) > LOST_CLAIM_MS)
          await this.store.finishRun(run.id, { ...run.outcome, lost: true }, at);
        continue;
      }
      const tally = run.renderId
        ? tallyRun(1, await this.store.renderJobOf(run.renderId))
        : tallyRun(run.attemptIds.length, await this.store.jobsOf(run.attemptIds));
      const news = runNews(tally, now.getTime(), run.stalledNotifiedAt);
      if (!news) continue;
      const claimed =
        news.kind === "finished"
          ? await this.store.claimFinished(run.id, at)
          : await this.store.claimStalled(run.id, at, run.stalledNotifiedAt);
      if (!claimed) continue;
      // every clip stopped by the creator: they know, nothing to say
      if (news.kind === "finished" && tally.done + tally.failed === 0) {
        await this.store.finishRun(run.id, { done: 0, failed: 0, stopped: tally.stopped, quiet: true }, at);
        continue;
      }
      const m = runMessage(run.title, tally, news, run.kind);
      const sent: Record<string, unknown> = {
        done: tally.done,
        failed: tally.failed,
        stopped: tally.stopped,
      };
      sent.email = await this.sendEmail(run.email, { subject: m.subject, text: `${m.body}\n\n${run.link}` });
      let pushed = 0;
      if (this.senders.push)
        for (const sub of await this.store.pushesOf(run.userId))
          if (await this.sendPush(sub, { title: m.subject, body: m.body, url: run.link })) pushed++;
      sent.push = pushed;
      this.log.info({
        event: `run_notify_${news.kind}`,
        note: `run ${run.id}: email ${sent.email}, push ${pushed}`,
      });
      if (news.kind === "finished") await this.store.finishRun(run.id, sent, at);
    }
  }

  private async sendEmail(to: string | null, m: { subject: string; text: string }): Promise<string> {
    if (!this.senders.email) return "not configured";
    if (!to) return "no address";
    try {
      await this.senders.email({ to, subject: m.subject, text: m.text });
      return "sent";
    } catch (err) {
      this.log.warn({ event: "run_notify_email_failed", note: (err as Error).message });
      return "failed";
    }
  }

  private async sendPush(sub: PushSubscriptionRow, m: Push): Promise<boolean> {
    if (!this.senders.push) return false;
    try {
      await this.senders.push(sub, m);
      return true;
    } catch (err) {
      if (err instanceof PushGone) await this.store.removePush(sub.id).catch(() => undefined);
      else this.log.warn({ event: "run_notify_push_failed", note: (err as Error).message });
      return false;
    }
  }
}

/**
 * The real senders, from the worker's environment. Email: Resend (RESEND_API_KEY; RESEND_FROM optional, default
 * Resend's shared test sender, which delivers only to the Resend account's own address). Push: Web Push with the
 * VAPID keys (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT). Either is null when its keys are not set.
 */
export async function sendersFromEnv(env: NodeJS.ProcessEnv): Promise<Senders> {
  const key = env.RESEND_API_KEY?.trim();
  const from = env.RESEND_FROM?.trim() || "Prism Studio <onboarding@resend.dev>";
  const to = env.RESEND_TO?.trim() || "";
  const email: Senders["email"] = key
    ? async (m) => {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          // RESEND_TO: every message to this address instead (Resend's shared sender delivers only to the Resend
          // account's own address, which need not be the one the creator signs in with)
          body: JSON.stringify({ from, to: [to || m.to], subject: m.subject, text: m.text }),
          signal: AbortSignal.timeout(15_000),
        });
        // the service's own message, never the key
        if (!r.ok) throw new Error(`email service answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
      }
    : null;

  const pub = env.VAPID_PUBLIC_KEY?.trim();
  const priv = env.VAPID_PRIVATE_KEY?.trim();
  let push: Senders["push"] = null;
  if (pub && priv) {
    const webpush = (await import("web-push")).default;
    webpush.setVapidDetails(env.VAPID_SUBJECT?.trim() || "mailto:notifications@example.com", pub, priv);
    push = async (to, m) => {
      try {
        await webpush.sendNotification(
          { endpoint: to.endpoint, keys: { p256dh: to.p256dh, auth: to.auth } },
          // a relative address opens on the site the device signed up from (see public/prism-sw.js)
          JSON.stringify(m),
          { TTL: 6 * 60 * 60 },
        );
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) throw new PushGone("device gone");
        throw new Error(`push service answered ${code ?? "no status"}`);
      }
    };
  }
  return { email, push };
}
