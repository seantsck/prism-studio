import type { GenerationModel, GenerationProviderInfo, ModelAvailability } from "@/domain/generation/schemas";
import { isOffered } from "@/domain/generation/models/offered";
import { missingConfig, readGenerationConfig, type GenerationConfig } from "./config";
import type { GenerationProviderAdapter } from "./provider";
import { MockProvider } from "./providers/mock";

/**
 * Which enabled providers are REAL (call an external service, may bill) and which are LOCAL TEST providers (the free
 * in-process mock). A disclosure only: provider choice stays explicit per job, so a registered mock can never be used
 * in place of a real provider.
 */
export function providerDisclosure(
  infos: readonly Pick<GenerationProviderInfo, "provider" | "kind">[],
  enabled: readonly string[],
): { real: string[]; localTest: string[] } {
  const on = infos.filter((i) => enabled.includes(i.provider));
  return {
    real: on.filter((i) => i.kind === "real").map((i) => i.provider),
    localTest: on.filter((i) => i.kind === "mock").map((i) => i.provider),
  };
}
import { RunwayProvider } from "./providers/runway/adapter";
import { OpenAIImageProvider } from "./providers/openai-image/adapter";
import { PhotoroomProvider } from "./providers/photoroom/adapter";
import { PrismMattingProvider } from "./providers/prism-matting/adapter";
import { ElevenLabsProvider } from "./providers/elevenlabs/adapter";
import { FakeElevenLabsTransport } from "./providers/elevenlabs/fake-transport";
import { SyncLabsProvider } from "./providers/sync/adapter";

/**
 * Server-side model registry: which providers/models exist, what they can do, whether they are enabled and
 * configured. It exposes availability WITHOUT credentials: `ModelAvailability` carries names of missing
 * configuration, never values.
 */

export class ModelRegistry {
  private readonly adapters_ = new Map<string, GenerationProviderAdapter>();

  constructor(
    adapters: GenerationProviderAdapter[],
    private readonly config: GenerationConfig,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {
    for (const a of adapters) this.adapters_.set(a.info().provider, a);
  }

  adapters(): GenerationProviderAdapter[] {
    return [...this.adapters_.values()];
  }

  providers(): GenerationProviderInfo[] {
    return [...this.adapters_.values()].map((a) => a.info());
  }

  adapter(provider: string): GenerationProviderAdapter | null {
    return this.adapters_.get(provider) ?? null;
  }

  /** The models offered for new work (lists and pickers). `model()` still finds one that is no longer offered. */
  models(): GenerationModel[] {
    return [...this.adapters_.values()]
      .flatMap((a) => a.listModels())
      .filter((m) => isOffered(m.provider, m.modelId));
  }

  model(provider: string, modelId: string): GenerationModel | null {
    return (
      this.adapter(provider)
        ?.listModels()
        .find((m) => m.modelId === modelId) ?? null
    );
  }

  /** The live-spend gate configuration (shared by the UI gate, submission and the worker). */
  spendPolicy(): GenerationConfig["paid"] {
    return this.config.paid;
  }

  /**
   * Mock models are free, and so is a provider that explicitly declares it runs locally at no cost (Phase 5B-I3, the
   * local matting engine). Everything else bills and is subject to the spend gate.
   */
  billsMoney(model: GenerationModel): boolean {
    if (model.kind === "mock") return false;
    return this.adapters_.get(model.provider)?.info().localNoCost !== true;
  }

  availabilityOf(model: GenerationModel): ModelAvailability {
    const adapter = this.adapters_.get(model.provider);
    const info = adapter?.info();
    const enabled = this.config.enabledProviders.includes(model.provider);
    // The customer-facing web/control plane never needs provider credentials merely to compile, price and queue
    // a request. When a provider is explicitly worker-backed, its separate execution deployment owns the secret.
    // Workers do not set this flag, so their registry still fails closed unless the real credential is present.
    // absent list (e.g. a hand-built config) = nothing is worker-backed: the strict credential check applies
    const workerBacked = (this.config.workerBackedProviders ?? []).includes(model.provider);
    const missing = info && !workerBacked ? missingConfig(info.requiredConfig, this.env) : [];
    const paidGenerationEnabled = !this.billsMoney(model) || this.config.paid.enabled;
    return {
      provider: model.provider,
      providerName: info?.displayName ?? model.provider,
      modelId: model.modelId,
      displayName: model.displayName,
      description: model.description,
      kind: model.kind,
      modalities: model.capabilities.modalities,
      enabled,
      configured: missing.length === 0,
      missingConfig: missing,
      paidGenerationEnabled,
      available: enabled && missing.length === 0 && model.lifecycle !== "retired" && paidGenerationEnabled,
      lifecycle: model.lifecycle,
    };
  }

  availability(): ModelAvailability[] {
    return this.models().map((m) => this.availabilityOf(m));
  }

  /** Models a user can pick right now. */
  usable(): GenerationModel[] {
    return this.models().filter((m) => this.availabilityOf(m).available);
  }
}

/** Builds the registry from environment configuration. New provider adapters are registered here. */
export function createRegistry(
  env: Record<string, string | undefined> = process.env,
  config: GenerationConfig = readGenerationConfig(env),
): ModelRegistry {
  // Phase 5A.2: customer-facing environments never offer the failure-simulation fixtures.
  const environment = (env.NEXT_PUBLIC_PRISM_STUDIO_ENVIRONMENT ?? "").trim();
  const customerFacing = environment === "production" || environment === "rehearsal";
  const adapters: GenerationProviderAdapter[] = [
    new MockProvider({
      stageDelayMs: config.mock.stageDelayMs,
      failureSimulations: !customerFacing,
      refuseFirst: customerFacing ? 0 : (config.mock.refuseFirst ?? 0),
    }),
  ];
  // Real adapters: registered always (so their availability and blockers are visible), enabled per deployment
  // through PRISM_STUDIO_GENERATION_PROVIDERS and configured through their own credentials.
  adapters.push(new RunwayProvider({ env }));
  // Phase 5B-I2: GPT Image directly through OpenAI (the worker owns its key; the SDK loads lazily on first call)
  adapters.push(new OpenAIImageProvider({ env }));
  // Phase 5B-I3: background removal inside the worker (local, free, deterministic; never a generative redraw)
  adapters.push(new PrismMattingProvider());
  // Phase 5B-I3b: hosted, paid matting; only on an explicit High Quality Removal (the worker owns its key)
  adapters.push(new PhotoroomProvider({ env }));
  // Voices (docs/voices.md): ElevenLabs, paid per character (the worker owns its key). Engineering only
  // (PRISM_STUDIO_ELEVENLABS_FAKE=1, never customer-facing): a local fake that needs no key and makes test tones.
  const fakeVoices = !customerFacing && env.PRISM_STUDIO_ELEVENLABS_FAKE === "1";
  const fakeTransport = fakeVoices ? new FakeElevenLabsTransport() : null;
  adapters.push(
    new ElevenLabsProvider({
      env,
      ...(fakeTransport ? { keyless: true, transportFactory: () => fakeTransport } : {}),
    }),
  );
  // Lip-sync dubbing (docs/lip-sync-dub.md): Sync Labs redraws a finished clip's mouths, paid per second (the worker
  // owns its key). Off until "sync" is in PRISM_STUDIO_GENERATION_PROVIDERS.
  adapters.push(new SyncLabsProvider({ env }));
  return new ModelRegistry(adapters, config, env);
}
