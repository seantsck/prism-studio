/**
 * Server-side generation configuration. Read from the environment ONLY on the server / in the worker.
 * Nothing here is ever sent to the browser, stored in a snapshot, exported in a brief or logged.
 *
 * Provider credentials follow one naming convention so adapters stay declarative:
 *     PRISM_STUDIO_PROVIDER_<PROVIDER_ID>_API_KEY      (adapter declares the names it needs in requiredConfig)
 * `.env.example` lists names only.
 */

export interface GenerationConfig {
  /** Provider ids enabled in this deployment. */
  enabledProviders: string[];
  /**
   * Providers whose credentials live only on a separate worker deployment. The web/control plane may
   * compile, price and queue these providers without holding their secret; execution workers must not
   * set this flag and still require the provider's real credential.
   */
  workerBackedProviders: string[];
  limits: {
    maxActivePerProject: number;
    maxSubmitsPerMinutePerUser: number;
    maxJobAttempts: number;
  };
  worker: {
    concurrency: number;
    leaseMs: number;
    heartbeatMs: number;
    idlePollMs: number;
  };
  download: {
    maxBytes: number;
    timeoutMs: number;
    maxRedirects: number;
  };
  mock: {
    /** Simulated provider latency. 0 = completes on the first poll (used by tests). */
    stageDelayMs: number;
    /**
     * true: the Reference Studio lists test models even where a real model can be used (a test server that needs
     * both: PRISM_STUDIO_SHOW_TEST_MODELS=1). Default false: beside a usable real model a test model is only a way to
     * make a test pattern by mistake, so the Studio leaves it out, with what it made.
     */
    showBesideRealModels?: boolean;
    /**
     * Engineering only (PRISM_STUDIO_MOCK_REFUSE_FIRST): the mock provider turns its first N submissions away as a
     * rate limit. Default 0. Never applied in a customer-facing environment (see createRegistry).
     */
    refuseFirst?: number;
  };
  /**
   * The live-spend gate. Providers that bill (Provider.billing === "paid") are refused unless `enabled` AND the
   * estimate is within `maxUsd`. Having a provider API key configured is never enough.
   */
  paid: {
    enabled: boolean;
    /** Per-generation ceiling in USD. null = no ceiling configured (which BLOCKS paid generation). */
    maxUsd: number | null;
  };
  /**
   * Candidate sets (Phase 2E): several paid generations submitted as ONE explicit experiment. The set ceiling is
   * a SERVER value (never taken from the client) and applies on top of the per-generation ceiling.
   */
  candidateSet: {
    /** Maximum total estimated USD of one set. null = not configured, which BLOCKS paid candidate sets. */
    maxUsd: number | null;
    maxCandidates: number;
  };
}

type Env = Record<string, string | undefined>;

const intFrom = (raw: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** A finite number > 0, or null (unset/garbage/zero/negative are all "no ceiling"). */
function positiveNumber(raw: string | undefined): number | null {
  const n = Number.parseFloat((raw ?? "").trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function readGenerationConfig(env: Env = process.env): GenerationConfig {
  const production = env.NODE_ENV === "production";
  const listed = (env.PRISM_STUDIO_GENERATION_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  // The mock provider is on by default outside production and must be enabled explicitly there.
  // Phase 5B-I3: the local matting engine (free, no upload) follows the same rule: on outside production, listed there.
  let enabledProviders = [...new Set([...listed, ...(production ? [] : ["mock", "prism-matting"])])];
  if (production && env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER === "1") enabledProviders.push("mock");
  // Opt-out for ONE process (e.g. a live paid run that should not even list the free mock). The default is unchanged,
  // and a registered mock is never a fallback anyway: every job names its own provider.
  if (env.PRISM_STUDIO_DISABLE_MOCK_PROVIDER === "1")
    enabledProviders = enabledProviders.filter((p) => p !== "mock");

  const workerBackedProviders = (env.PRISM_STUDIO_WORKER_BACKED_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    enabledProviders: [...new Set(enabledProviders)],
    workerBackedProviders: [...new Set(workerBackedProviders)],
    limits: {
      maxActivePerProject: intFrom(env.PRISM_STUDIO_GENERATION_MAX_ACTIVE_PER_PROJECT, 3, 1, 50),
      maxSubmitsPerMinutePerUser: intFrom(env.PRISM_STUDIO_GENERATION_MAX_SUBMITS_PER_MINUTE, 10, 1, 600),
      maxJobAttempts: intFrom(env.PRISM_STUDIO_GENERATION_MAX_ATTEMPTS, 4, 1, 20),
    },
    worker: {
      concurrency: intFrom(env.PRISM_STUDIO_WORKER_CONCURRENCY, 2, 1, 16),
      leaseMs: intFrom(env.PRISM_STUDIO_WORKER_LEASE_MS, 60_000, 5_000, 600_000),
      heartbeatMs: intFrom(env.PRISM_STUDIO_WORKER_HEARTBEAT_MS, 20_000, 1_000, 300_000),
      idlePollMs: intFrom(env.PRISM_STUDIO_WORKER_IDLE_POLL_MS, 2_000, 100, 60_000),
    },
    download: {
      maxBytes: intFrom(env.PRISM_STUDIO_GENERATION_MAX_DOWNLOAD_BYTES, 50 * 1024 * 1024, 1024),
      timeoutMs: intFrom(env.PRISM_STUDIO_GENERATION_DOWNLOAD_TIMEOUT_MS, 60_000, 1_000, 600_000),
      maxRedirects: intFrom(env.PRISM_STUDIO_GENERATION_MAX_REDIRECTS, 3, 0, 10),
    },
    mock: {
      stageDelayMs: intFrom(env.PRISM_STUDIO_MOCK_STAGE_DELAY_MS, 1_500, 0, 60_000),
      showBesideRealModels: env.PRISM_STUDIO_SHOW_TEST_MODELS === "1",
      refuseFirst: intFrom(env.PRISM_STUDIO_MOCK_REFUSE_FIRST, 0, 0, 1_000),
    },
    paid: {
      enabled: ["1", "true"].includes((env.PRISM_STUDIO_ALLOW_PAID_GENERATION ?? "").trim().toLowerCase()),
      maxUsd: positiveNumber(env.PRISM_STUDIO_MAX_GENERATION_USD),
    },
    candidateSet: {
      maxUsd: positiveNumber(env.PRISM_STUDIO_MAX_CANDIDATE_SET_USD),
      maxCandidates: intFrom(env.PRISM_STUDIO_MAX_CANDIDATES_PER_SET, 6, 1, 8),
    },
  };
}

/** Environment variable name an adapter reads a provider credential from. */
export function providerEnvName(provider: string, key: string): string {
  return `PRISM_STUDIO_PROVIDER_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_${key.toUpperCase()}`;
}

/** Names of the configuration entries that are missing (never their values). */
export function missingConfig(required: readonly string[], env: Env = process.env): string[] {
  return required.filter((name) => !env[name]?.trim());
}
