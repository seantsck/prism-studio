import { describe, expect, it } from "vitest";
import { MemoryRunNotifications, renderJob } from "@/data/run-notifications";
import type { RunJob } from "@/domain/run-notify";
import { PushGone, RunNotifier, type Email, type Push } from "../run-notifier";

const silent = { info() {}, warn() {}, error() {} };
const job = (status: string, at: string): RunJob => ({
  status,
  createdAt: at,
  startedAt: at,
  completedAt: at,
});

function world() {
  const statuses = new Map<string, string>();
  const at = new Date().toISOString();
  const store = new MemoryRunNotifications(async (ids) =>
    ids.map((id) => job(statuses.get(id) ?? "queued", at)),
  );
  const emails: Email[] = [];
  const pushes: Array<{ to: string; m: Push }> = [];
  const gone = new Set<string>();
  const notifier = new RunNotifier(
    store,
    {
      email: async (m) => void emails.push(m),
      push: async (to, m) => {
        if (gone.has(to.endpoint)) throw new PushGone("gone");
        pushes.push({ to: to.endpoint, m });
      },
    },
    silent,
    0,
  );
  return { statuses, store, emails, pushes, gone, notifier };
}

const run = {
  projectId: "p",
  userId: "u",
  kind: "film" as const,
  title: "Episode 1: filming",
  link: "https://studio.example/projects/x/film?ep=ep-1",
  email: "me@example.com",
  attemptIds: ["a", "b"],
};

describe("run notifications, the worker's side", () => {
  it("says nothing while the run goes on; then exactly once, by email and on every device", async () => {
    const w = world();
    await w.store.savePush({
      userId: "u",
      endpoint: "https://push.example/1",
      p256dh: "k",
      auth: "s",
      label: "",
    });
    await w.store.savePush({
      userId: "u",
      endpoint: "https://push.example/2",
      p256dh: "k",
      auth: "s",
      label: "",
    });
    await w.store.createRun(run);
    w.statuses.set("a", "succeeded");
    await w.notifier.check();
    // only the two "notifications are on" pushes so far
    expect(w.emails).toHaveLength(0);
    expect(w.pushes.map((p) => p.m.body)).toEqual([
      expect.stringContaining("Notifications are on"),
      expect.stringContaining("Notifications are on"),
    ]);
    w.statuses.set("b", "failed");
    await w.notifier.check();
    await w.notifier.check();
    expect(w.emails).toEqual([
      {
        to: "me@example.com",
        subject: "Episode 1: filming: done, 1 failed",
        text: expect.stringContaining(run.link),
      },
    ]);
    const told = w.pushes.slice(2);
    expect(told.map((p) => p.to)).toEqual(["https://push.example/1", "https://push.example/2"]);
    expect(told[0]!.m).toMatchObject({ title: "Episode 1: filming: done, 1 failed", url: run.link });
    const [r] = w.store.runs;
    expect(r!.notifiedAt).not.toBeNull();
    expect(r!.outcome).toMatchObject({ done: 1, failed: 1, email: "sent", push: 2 });
  });

  it("a device the push service no longer knows is dropped", async () => {
    const w = world();
    await w.store.savePush({
      userId: "u",
      endpoint: "https://push.example/old",
      p256dh: "k",
      auth: "s",
      label: "",
    });
    w.gone.add("https://push.example/old");
    await w.notifier.check();
    expect(w.store.pushes).toHaveLength(0);
  });

  it("a run the creator stopped entirely is closed without a message", async () => {
    const w = world();
    await w.store.createRun(run);
    w.statuses.set("a", "cancelled");
    w.statuses.set("b", "cancelled");
    await w.notifier.check();
    expect(w.emails).toHaveLength(0);
    expect(w.store.runs[0]!.outcome).toMatchObject({ quiet: true });
  });

  it("with no email service and no push keys it does nothing at all", async () => {
    const store = new MemoryRunNotifications(async () => []);
    await store.createRun(run);
    await new RunNotifier(store, { email: null, push: null }, silent, 0).check();
    expect(store.runs[0]!.notifiedAt).toBeNull();
  });

  it("an episode video: told once when it is ready, or that it could not be made", async () => {
    for (const [status, subject] of [
      ["completed", "Episode 1 video is ready"],
      ["failed", "Episode 1 video could not be made"],
    ] as const) {
      let now = "assembling";
      const at = new Date().toISOString();
      const store = new MemoryRunNotifications(
        async () => [],
        async () => [renderJob({ status: now, created_at: at, heartbeat_at: at })],
      );
      const emails: Email[] = [];
      const notifier = new RunNotifier(
        store,
        { email: async (m) => void emails.push(m), push: null },
        silent,
        0,
      );
      await store.createRun({
        ...run,
        kind: "render",
        title: "Episode 1 video",
        attemptIds: [],
        renderId: "r1",
      });
      await notifier.check();
      expect(emails).toHaveLength(0);
      now = status;
      await notifier.check();
      await notifier.check();
      expect(emails.map((e) => e.subject)).toEqual([subject]);
      expect((await store.openRuns(10)).length).toBe(0);
    }
  });

  it("a render's heartbeat counts as moving; one never picked up is said to be stuck", () => {
    const t = "2026-12-04T12:00:00.000Z";
    expect(
      renderJob({ status: "rendering_segments", created_at: t, heartbeat_at: "2026-12-04T12:30:00Z" }),
    ).toMatchObject({
      status: "running",
      startedAt: "2026-12-04T12:30:00Z",
    });
    expect(renderJob({ status: "queued", created_at: t })).toMatchObject({
      status: "running",
      startedAt: null,
    });
  });
});
