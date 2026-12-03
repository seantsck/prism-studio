/**
 * The boundary between the ElevenLabs adapter and the network. Exactly ONE transport (`http-transport.ts`, lazily
 * imported by the adapter, only where a job executes) holds the key and talks to ElevenLabs. Tests and local runs use
 * `FakeElevenLabsTransport`; no test ever reaches ElevenLabs.
 */
export interface ElevenLabsAudio {
  bytes: Uint8Array;
  /** As returned (expected: audio/mpeg). */
  contentType: string | null;
  /** `character-cost` when ElevenLabs sends it (characters billed for this request). */
  characterCost: number | null;
  /** ElevenLabs' `request-id`, when sent. */
  requestId: string | null;
}

export interface ElevenLabsPreview {
  bytes: Uint8Array;
  contentType: string | null;
  generatedVoiceId: string;
  durationSecs: number | null;
}

export interface CallOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ElevenLabsTransport {
  /** EXACTLY one outbound request each. Never retried here: Prism's queue owns every retry decision. */
  speak(
    call: CallOptions & {
      voiceId: string;
      text: string;
      modelId: string;
      outputFormat: string;
      previousText?: string;
      nextText?: string;
    },
  ): Promise<ElevenLabsAudio>;
  design(
    call: CallOptions & { description: string; text: string; modelId: string; outputFormat: string },
  ): Promise<{ previews: ElevenLabsPreview[]; characterCost: number | null }>;
  keep(
    call: CallOptions & { name: string; description: string; generatedVoiceId: string },
  ): Promise<{ voiceId: string }>;
  /** Music (docs/music.md): an instrumental piece from a mood, exactly as long as asked. */
  music(
    call: CallOptions & { prompt: string; lengthMs: number; outputFormat: string },
  ): Promise<ElevenLabsAudio>;
  /** Sound effects (docs/sound.md): a sound made from a description, exactly as long as asked. */
  sound(
    call: CallOptions & {
      text: string;
      durationSeconds: number;
      /** made to repeat without a seam (a scene's background) */
      loop?: boolean;
      promptInfluence: number;
      outputFormat: string;
    },
  ): Promise<ElevenLabsAudio>;
  /** Instant Voice Cloning: a voice made from the creator's own recording. */
  clone(
    call: CallOptions & {
      name: string;
      description: string;
      recording: { bytes: Uint8Array; mime: string; filename: string };
    },
  ): Promise<{ voiceId: string; requiresVerification: boolean }>;
}

/** A transport failure reduced to a status and a safe code (never the key, never the request). */
export class ElevenLabsTransportError extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string,
    message: string,
    /** True when the request may have been processed (timeout, dropped connection, 5xx): possibly billed. */
    readonly ambiguous: boolean,
    /** ElevenLabs' own error status (`quota_exceeded`, `voice_limit_reached`...), when it sent one. */
    readonly providerStatus: string | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}
