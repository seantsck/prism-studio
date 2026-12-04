/**
 * RENDERS ON THEIR OWN MACHINES (docs/render-sandbox.md). With PRISM_STUDIO_RENDER_IN_SANDBOX=1 the render daemon stops
 * rendering itself and becomes a small dispatcher: every few seconds it counts the renders a worker could claim and
 * starts one machine (a Vercel Sandbox) for each, up to a maximum at once. Each machine runs the ordinary render worker
 * ONCE: it claims one render through the same lease as today, renders it (several pieces at once), and stops. Nothing
 * about a render's rows, cache, progress or notifications changes; only where the ffmpeg work runs.
 *
 * A machine started a moment ago has not claimed yet: it counts against the queue for `bootGraceMs`, so one queued
 * render never gets two machines. If a machine cannot be started at all (Sandbox not available), the dispatcher renders
 * that one in its own process, as the daemon did before, so renders never stall on the new path.
 */

export interface RenderMachine {
  /** resolves when the machine has finished (its render done, failed, or none to claim) and has been stopped */
  done: Promise<void>;
}

export interface RenderDispatcherDeps {
  /** renders a worker could claim now */
  claimableCount(): Promise<number>;
  /** starts one machine that renders one render; throws when machines cannot be started */
  launch(): Promise<RenderMachine>;
  /** renders one render in this process (the fallback when no machine can be started) */
  renderHere(): Promise<unknown>;
  now?: () => number;
  /** most machines at once (each is one render) */
  maxMachines: number;
  /** how long a fresh machine counts as "about to claim" */
  bootGraceMs?: number;
  logger?: (line: string) => void;
}

export class RenderSandboxDispatcher {
  private readonly running = new Map<number, { startedAt: number }>();
  private seq = 0;
  constructor(private readonly deps: RenderDispatcherDeps) {}

  get machines() {
    return this.running.size;
  }

  /** One look at the queue: starts the machines it needs. Returns how many it started. */
  async tick(): Promise<number> {
    const now = this.deps.now?.() ?? Date.now();
    const grace = this.deps.bootGraceMs ?? 4 * 60_000;
    const claimable = await this.deps.claimableCount();
    const booting = [...this.running.values()].filter((m) => now - m.startedAt < grace).length;
    const wanted = Math.min(this.deps.maxMachines - this.running.size, claimable - booting);
    let started = 0;
    for (let i = 0; i < wanted; i++) {
      const id = ++this.seq;
      let machine: RenderMachine;
      try {
        machine = await this.deps.launch();
      } catch (err) {
        this.deps.logger?.(
          `could not start a render machine (${err instanceof Error ? err.message : String(err)}); rendering here instead`,
        );
        await this.deps.renderHere().catch((e: unknown) => {
          this.deps.logger?.(`render here failed: ${e instanceof Error ? e.message : String(e)}`);
        });
        return started;
      }
      this.running.set(id, { startedAt: now });
      started++;
      void machine.done
        .catch((err: unknown) => {
          this.deps.logger?.(
            `render machine ${id} ended with an error: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => this.running.delete(id));
    }
    return started;
  }
}
