import { redactText } from "@/lib/auth/redact";
import { ELEVENLABS_API_BASE } from "./config";
import {
  ElevenLabsTransportError,
  type CallOptions,
  type ElevenLabsAudio,
  type ElevenLabsPreview,
  type ElevenLabsTransport,
} from "./transport";

/**
 * The real ElevenLabs transport (plain `fetch`, no SDK). Loaded lazily by the adapter in the worker only.
 *  - `xi-api-key` is set here and nowhere else; it is never logged, returned or included in an error.
 *  - One request per call; no automatic retry (no idempotency key exists, so an ambiguous outcome is never re-sent).
 *  - `fetchImpl` lets a caller trap the network (tests).
 */
export class HttpElevenLabsTransport implements ElevenLabsTransport {
  constructor(private readonly opts: { apiKey: string; fetchImpl?: typeof fetch; base?: string }) {}

  private async post(path: string, body: unknown, call: CallOptions, accept: string): Promise<Response> {
    const timeout = AbortSignal.timeout(call.timeoutMs);
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.base ?? ELEVENLABS_API_BASE}${path}`, {
        method: "POST",
        // a multipart form sets its own content type (with its boundary)
        headers:
          body instanceof FormData
            ? { "xi-api-key": this.opts.apiKey, accept }
            : { "xi-api-key": this.opts.apiKey, "content-type": "application/json", accept },
        body: body instanceof FormData ? body : JSON.stringify(body),
        signal,
      });
    } catch (err) {
      const timedOut = (err as { name?: string })?.name === "TimeoutError";
      throw new ElevenLabsTransportError(
        null,
        timedOut ? "timeout" : "connection",
        timedOut ? "ElevenLabs did not answer in time." : "The connection to ElevenLabs failed.",
        true,
      );
    }
    if (!res.ok) {
      // ElevenLabs answers {detail: {status, message}} or {detail: [validation errors]}; keep a short, redacted message
      let detail = "";
      let status: string | null = null;
      try {
        const body = (await res.json()) as { detail?: unknown };
        const d = body?.detail as { status?: unknown; message?: unknown } | unknown[] | string | undefined;
        if (typeof d === "string") detail = d;
        else if (Array.isArray(d))
          detail = String((d[0] as { msg?: unknown } | undefined)?.msg ?? "The request was not accepted.");
        else if (d && typeof d === "object") {
          detail = typeof d.message === "string" ? d.message : "";
          status = typeof d.status === "string" ? d.status.slice(0, 60) : null;
        }
      } catch {
        detail = "";
      }
      const retryAfter = Number(res.headers.get("retry-after"));
      throw new ElevenLabsTransportError(
        res.status,
        `http_${res.status}`,
        redactText(detail || `ElevenLabs returned HTTP ${res.status}.`).slice(0, 200),
        res.status >= 500,
        status,
        Number.isFinite(retryAfter) && retryAfter > 0 ? Math.round(retryAfter * 1000) : null,
      );
    }
    return res;
  }

  async speak(call: Parameters<ElevenLabsTransport["speak"]>[0]): Promise<ElevenLabsAudio> {
    const res = await this.post(
      `/v1/text-to-speech/${encodeURIComponent(call.voiceId)}?output_format=${encodeURIComponent(call.outputFormat)}`,
      {
        text: call.text,
        model_id: call.modelId,
        ...(call.previousText ? { previous_text: call.previousText } : {}),
        ...(call.nextText ? { next_text: call.nextText } : {}),
      },
      call,
      "audio/mpeg",
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      bytes,
      contentType: res.headers.get("content-type"),
      characterCost: numberHeader(res, "character-cost"),
      requestId: res.headers.get("request-id"),
    };
  }

  async music(call: Parameters<ElevenLabsTransport["music"]>[0]): Promise<ElevenLabsAudio> {
    const res = await this.post(
      `/v1/music?output_format=${encodeURIComponent(call.outputFormat)}`,
      { prompt: call.prompt, music_length_ms: call.lengthMs, force_instrumental: true },
      call,
      "audio/mpeg",
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      bytes,
      contentType: res.headers.get("content-type"),
      characterCost: null,
      requestId: res.headers.get("request-id"),
    };
  }

  async sound(call: Parameters<ElevenLabsTransport["sound"]>[0]): Promise<ElevenLabsAudio> {
    const res = await this.post(
      `/v1/sound-generation?output_format=${encodeURIComponent(call.outputFormat)}`,
      {
        text: call.text,
        duration_seconds: call.durationSeconds,
        ...(call.loop ? { loop: true } : {}),
        prompt_influence: call.promptInfluence,
      },
      call,
      "audio/mpeg",
    );
    const bytes = new Uint8Array(await res.arrayBuffer());
    return {
      bytes,
      contentType: res.headers.get("content-type"),
      characterCost: null,
      requestId: res.headers.get("request-id"),
    };
  }

  async design(
    call: Parameters<ElevenLabsTransport["design"]>[0],
  ): Promise<{ previews: ElevenLabsPreview[]; characterCost: number | null }> {
    const res = await this.post(
      `/v1/text-to-voice/design?output_format=${encodeURIComponent(call.outputFormat)}`,
      { voice_description: call.description, model_id: call.modelId, text: call.text },
      call,
      "application/json",
    );
    const body = (await res.json()) as {
      previews?: Array<{
        audio_base_64?: unknown;
        generated_voice_id?: unknown;
        media_type?: unknown;
        duration_secs?: unknown;
      }>;
    };
    const previews: ElevenLabsPreview[] = [];
    for (const p of body.previews ?? []) {
      if (typeof p.audio_base_64 !== "string" || typeof p.generated_voice_id !== "string") continue;
      previews.push({
        bytes: new Uint8Array(Buffer.from(p.audio_base_64, "base64")),
        contentType: typeof p.media_type === "string" ? p.media_type : null,
        generatedVoiceId: p.generated_voice_id.slice(0, 200),
        durationSecs: typeof p.duration_secs === "number" ? p.duration_secs : null,
      });
    }
    return { previews, characterCost: numberHeader(res, "character-cost") };
  }

  async keep(call: Parameters<ElevenLabsTransport["keep"]>[0]): Promise<{ voiceId: string }> {
    const res = await this.post(
      "/v1/text-to-voice",
      {
        voice_name: call.name,
        voice_description: call.description,
        generated_voice_id: call.generatedVoiceId,
      },
      call,
      "application/json",
    );
    const body = (await res.json()) as { voice_id?: unknown };
    if (typeof body.voice_id !== "string" || !body.voice_id)
      throw new ElevenLabsTransportError(
        res.status,
        "no_voice_id",
        "ElevenLabs did not return the new voice.",
        true,
      );
    return { voiceId: body.voice_id.slice(0, 200) };
  }

  async clone(
    call: Parameters<ElevenLabsTransport["clone"]>[0],
  ): Promise<{ voiceId: string; requiresVerification: boolean }> {
    const form = new FormData();
    form.set("name", call.name);
    if (call.description) form.set("description", call.description);
    form.append(
      "files",
      new Blob([Buffer.from(call.recording.bytes)], { type: call.recording.mime }),
      call.recording.filename,
    );
    const res = await this.post("/v1/voices/add", form, call, "application/json");
    const body = (await res.json()) as { voice_id?: unknown; requires_verification?: unknown };
    if (typeof body.voice_id !== "string" || !body.voice_id)
      throw new ElevenLabsTransportError(
        res.status,
        "no_voice_id",
        "ElevenLabs did not return the new voice.",
        true,
      );
    return {
      voiceId: body.voice_id.slice(0, 200),
      requiresVerification: body.requires_verification === true,
    };
  }
}

function numberHeader(res: Response, name: string): number | null {
  if (!res.headers.has(name)) return null;
  const n = Number(res.headers.get(name));
  return Number.isFinite(n) && n >= 0 ? n : null;
}
