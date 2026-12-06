/**
 * The boundary between the Sync Labs adapter and the network. Exactly ONE transport (`http-transport.ts`, lazily
 * imported by the adapter where a job executes) holds the key and talks to Sync Labs. Tests use a fake.
 */
export interface SyncGeneration {
  id: string;
  status: string;
  outputUrl: string | null;
  outputDurationSeconds: number | null;
  error: string | null;
  errorCode: string | null;
}

export interface SyncTransport {
  /** Uploads one file (presigned PUT) and returns the URL a generation can read it from. */
  upload(file: { bytes: Uint8Array; mime: string; filename: string }): Promise<string>;
  create(body: Record<string, unknown>, idempotencyKey: string): Promise<SyncGeneration>;
  get(id: string): Promise<SyncGeneration>;
}

/** A transport failure reduced to a status and a safe code (never the key, never the request). */
export class SyncTransportError extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string,
    message: string,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}
