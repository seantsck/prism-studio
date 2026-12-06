import { redactText } from "@/lib/auth/redact";
import { SYNC_API_BASE } from "./config";
import { SyncTransportError, type SyncGeneration, type SyncTransport } from "./transport";

/**
 * The real Sync Labs transport (plain `fetch`, no SDK). Loaded lazily by the adapter in the worker only. `x-api-key`
 * is set here and nowhere else; it is never logged, returned or included in an error. No automatic retry: Prism's
 * queue owns retries, and generation creation carries the attempt's idempotency key.
 */
const TIMEOUT_MS = 60_000;

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

function generationOf(body: Record<string, unknown>): SyncGeneration {
  const id = str(body.id);
  if (!id) throw new SyncTransportError(null, "bad_response", "Sync Labs answered without a generation id.");
  const d = Number(body.outputDuration);
  return {
    id,
    status: String(body.status ?? ""),
    outputUrl: str(body.outputUrl),
    outputDurationSeconds: Number.isFinite(d) && d > 0 ? d : null,
    error: str(body.error) ? redactText(String(body.error)).slice(0, 300) : null,
    errorCode: str(body.errorCode),
  };
}

export class HttpSyncTransport implements SyncTransport {
  constructor(private readonly opts: { apiKey: string; fetchImpl?: typeof fetch }) {}

  private async call(path: string, init: RequestInit): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await (this.opts.fetchImpl ?? fetch)(`${SYNC_API_BASE}${path}`, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), "x-api-key": this.opts.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      const timedOut = (err as { name?: string })?.name === "TimeoutError";
      throw new SyncTransportError(
        null,
        timedOut ? "timeout" : "connection",
        timedOut ? "Sync Labs did not answer in time." : "The connection to Sync Labs failed.",
      );
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!res.ok) {
      const retry = Number(body.retryAfterSeconds ?? res.headers.get("retry-after"));
      throw new SyncTransportError(
        res.status,
        str(body.errorCode) ?? `http_${res.status}`,
        redactText(String(body.message ?? `Sync Labs returned HTTP ${res.status}.`)).slice(0, 200),
        Number.isFinite(retry) && retry > 0 ? retry * 1000 : null,
      );
    }
    return body;
  }

  async upload(file: { bytes: Uint8Array; mime: string; filename: string }): Promise<string> {
    const slot = await this.call("/v2/assets/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileName: file.filename, contentType: file.mime, size: file.bytes.byteLength }),
    });
    const uploadUrl = str(slot.uploadUrl);
    const url = str(slot.url);
    if (!uploadUrl || !url) throw new SyncTransportError(null, "bad_response", "Sync Labs gave no upload address.");
    let put: Response;
    try {
      // a plain PUT to the presigned address: no key, same content type
      put = await (this.opts.fetchImpl ?? fetch)(uploadUrl, {
        method: "PUT",
        headers: { "content-type": file.mime },
        body: Buffer.from(file.bytes),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new SyncTransportError(null, "upload_failed", "Uploading to Sync Labs failed.");
    }
    if (!put.ok) throw new SyncTransportError(put.status, `upload_http_${put.status}`, "Uploading to Sync Labs failed.");
    return url;
  }

  async create(body: Record<string, unknown>, idempotencyKey: string): Promise<SyncGeneration> {
    return generationOf(
      await this.call("/v2/generate", {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify(body),
      }),
    );
  }

  async get(id: string): Promise<SyncGeneration> {
    return generationOf(await this.call(`/v2/generate/${encodeURIComponent(id)}`, { method: "GET" }));
  }
}
