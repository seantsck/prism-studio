import "server-only";
import { headers } from "next/headers";
import type { MemoryRepository } from "@/data/memory-repository";
import {
  MemoryRunNotifications,
  PostgresRunNotifications,
  type RunKind,
  type RunNotificationOwner,
} from "@/data/run-notifications";
import { rlsPreamble } from "@/data/postgres-repository";
import { persistenceMode } from "@/lib/supabase/config";
import { requireUser } from "./auth";
import { getPool } from "./db";
import { getRepo } from "./repo";

declare global {
  var __prismRunNotificationStores: WeakMap<MemoryRepository, MemoryRunNotifications> | undefined;
}

/** Run notifications for the current user (docs/run-notifications.md): RLS as them, or the in-process store. */
export async function getRunNotifications(): Promise<RunNotificationOwner> {
  if (persistenceMode() === "memory") {
    const repo = (await getRepo()) as MemoryRepository;
    // one store per in-process repository (tests make a new one each time), shared by every bundle of the server
    const memoryStores = (globalThis.__prismRunNotificationStores ??= new WeakMap());
    let store = memoryStores.get(repo);
    if (!store) {
      store = new MemoryRunNotifications(async (ids) =>
        (await repo.generation.listJobsForAttempts(ids)).map((j) => ({
          status: j.status,
          startedAt: j.startedAt,
          completedAt: j.completedAt,
          createdAt: j.createdAt,
        })),
      );
      memoryStores.set(repo, store);
    }
    return store;
  }
  const user = await requireUser();
  return new PostgresRunNotifications(getPool(), rlsPreamble({ sub: user.id, email: user.email }));
}

/** This site's address as the creator reached it, for links in emails (the worker has no idea of it). */
export async function siteOrigin(): Promise<string> {
  try {
    const h = await headers();
    const host = h.get("x-forwarded-host") ?? h.get("host");
    if (host)
      return `${h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https")}://${host}`;
  } catch {
    /* not in a request (tests) */
  }
  return (process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");
}

/**
 * Records a run (Film, pictures, …) to be told about when it is done. Never fails the run itself: a project without migration 0078
 * (or any other trouble) only means no message.
 */
export async function recordRun(args: {
  /** what the run makes (default: Film's clips) */
  kind?: RunKind;
  projectId: string;
  title: string;
  path: string;
  attemptIds: string[];
  /** an episode video: the render to tell about (0080) */
  renderId?: string;
}): Promise<boolean> {
  if (!args.attemptIds.length && !args.renderId) return false;
  try {
    const user = await requireUser();
    await (
      await getRunNotifications()
    ).createRun({
      projectId: args.projectId,
      userId: user.id,
      kind: args.kind ?? "film",
      title: args.title,
      link: `${await siteOrigin()}${args.path}`,
      email: user.email,
      attemptIds: args.attemptIds.slice(0, 1000),
      renderId: args.renderId ?? null,
    });
    return true;
  } catch {
    return false;
  }
}
