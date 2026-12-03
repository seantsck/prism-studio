import {
  ElevenLabsTransportError,
  type ElevenLabsAudio,
  type ElevenLabsPreview,
  type ElevenLabsTransport,
} from "./transport";

/**
 * Test double for ElevenLabs: records every call, never touches the network, and answers with short WAV tones whose
 * length follows the text (about 90 ms per character, at least 0.6 s). Designed voices get ids `fake-gen-<n>`, kept
 * voices `fake-voice-<n>`.
 */
export class FakeElevenLabsTransport implements ElevenLabsTransport {
  readonly calls: Array<{
    op: "speak" | "design" | "keep" | "clone" | "sound" | "music";
    [k: string]: unknown;
  }> = [];
  failures: ElevenLabsTransportError[] = [];
  private n = 0;

  private fail() {
    const f = this.failures.shift();
    if (f) throw f;
  }

  async speak(call: Parameters<ElevenLabsTransport["speak"]>[0]): Promise<ElevenLabsAudio> {
    this.calls.push({ op: "speak", voiceId: call.voiceId, text: call.text, modelId: call.modelId });
    this.fail();
    return {
      bytes: toneWav(secondsFor(call.text), pitchOf(call.voiceId)),
      contentType: "audio/wav",
      characterCost: [...call.text].length,
      requestId: `fake-req-${++this.n}`,
    };
  }

  /** Music exactly as long as asked: a soft tone (no network, no key). */
  async music(call: Parameters<ElevenLabsTransport["music"]>[0]): Promise<ElevenLabsAudio> {
    this.calls.push({ op: "music", prompt: call.prompt, lengthMs: call.lengthMs });
    this.fail();
    return {
      bytes: toneWav(call.lengthMs / 1000, 330),
      contentType: "audio/wav",
      characterCost: null,
      requestId: `fake-req-${++this.n}`,
    };
  }

  /** A sound exactly as long as asked: a soft low tone (no network, no key). */
  async sound(call: Parameters<ElevenLabsTransport["sound"]>[0]): Promise<ElevenLabsAudio> {
    this.calls.push({
      op: "sound",
      text: call.text,
      durationSeconds: call.durationSeconds,
      loop: call.loop ?? false,
    });
    this.fail();
    return {
      bytes: toneWav(call.durationSeconds, 110),
      contentType: "audio/wav",
      characterCost: null,
      requestId: `fake-req-${++this.n}`,
    };
  }

  async design(
    call: Parameters<ElevenLabsTransport["design"]>[0],
  ): Promise<{ previews: ElevenLabsPreview[]; characterCost: number | null }> {
    this.calls.push({ op: "design", description: call.description, text: call.text, modelId: call.modelId });
    this.fail();
    const previews: ElevenLabsPreview[] = [0, 1, 2].map((i) => {
      const id = `fake-gen-${++this.n}`;
      return {
        bytes: toneWav(Math.min(4, secondsFor(call.text)), pitchOf(id) + i * 40),
        contentType: "audio/wav",
        generatedVoiceId: id,
        durationSecs: Math.min(4, secondsFor(call.text)),
      };
    });
    return { previews, characterCost: [...call.text].length };
  }

  async keep(call: Parameters<ElevenLabsTransport["keep"]>[0]): Promise<{ voiceId: string }> {
    this.calls.push({ op: "keep", name: call.name, generatedVoiceId: call.generatedVoiceId });
    this.fail();
    return { voiceId: `fake-voice-${call.generatedVoiceId.replace(/^fake-gen-/, "")}` };
  }

  async clone(
    call: Parameters<ElevenLabsTransport["clone"]>[0],
  ): Promise<{ voiceId: string; requiresVerification: boolean }> {
    this.calls.push({ op: "clone", name: call.name, bytes: call.recording.bytes.length });
    this.fail();
    return { voiceId: `fake-clone-${++this.n}`, requiresVerification: false };
  }
}

const secondsFor = (text: string) => Math.max(0.6, [...text].length * 0.09);
const pitchOf = (id: string) => 180 + ([...id].reduce((h, c) => h + c.charCodeAt(0), 0) % 160);

/** A mono 16 kHz 16-bit PCM WAV: a quiet tone that fades in and out. */
export function toneWav(seconds: number, hz: number): Uint8Array {
  const rate = 16_000;
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 800, (n - i) / 800);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 3000 * env), 44 + i * 2);
  }
  return new Uint8Array(buf);
}
