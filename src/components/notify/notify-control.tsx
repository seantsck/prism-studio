"use client";

import { useEffect, useState } from "react";
import { pushState, turnOffPush, turnOnPush } from "@/server/run-notification-actions";

/**
 * Push notifications on this browser or phone (docs/run-notifications.md). The generation worker sends one when a
 * long run is done; this only signs the device up (or off). Hidden where the browser can't take pushes. On an iPhone
 * a site can take them only once it's added to the Home Screen and opened from there, so that is said instead.
 */
const KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "";

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (base64url.length % 4)) % 4);
  const raw = atob((base64url + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

type State = "unknown" | "unsupported" | "ios-home-screen" | "blocked" | "off" | "on" | "working";

export function NotifyControl() {
  const [state, setState] = useState<State>("unknown");
  const [note, setNote] = useState("");

  useEffect(() => {
    void (async () => {
      const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
      const standalone = window.matchMedia?.("(display-mode: standalone)").matches;
      if (
        !KEY ||
        !("serviceWorker" in navigator) ||
        !("PushManager" in window) ||
        !("Notification" in window)
      ) {
        setState(ios && !standalone ? "ios-home-screen" : "unsupported");
        return;
      }
      if (Notification.permission === "denied") return setState("blocked");
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      setState(sub && (await pushState(sub.endpoint)) ? "on" : "off");
    })().catch(() => setState("unsupported"));
  }, []);

  const on = async () => {
    setState("working");
    setNote("");
    try {
      if ((await Notification.requestPermission()) !== "granted") return setState("blocked");
      const reg = await navigator.serviceWorker.register("/prism-sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(KEY) }));
      const json = sub.toJSON();
      const form = new FormData();
      form.set("endpoint", sub.endpoint);
      form.set("p256dh", json.keys?.p256dh ?? "");
      form.set("auth", json.keys?.auth ?? "");
      form.set("label", navigator.userAgent.slice(0, 200));
      const r = await turnOnPush(form);
      setNote(r.ok ? (r.message ?? "") : r.error);
      setState(r.ok ? "on" : "off");
    } catch {
      setNote("This browser could not turn notifications on.");
      setState("off");
    }
  };

  const off = async () => {
    setState("working");
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        const form = new FormData();
        form.set("endpoint", sub.endpoint);
        await turnOffPush(form);
        await sub.unsubscribe();
      }
      setNote("");
      setState("off");
    } catch {
      setState("on");
    }
  };

  if (state === "unknown" || state === "unsupported") return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-muted" data-testid="notify-control">
      {state === "ios-home-screen" ? (
        <span>
          To get notifications on this iPhone, add Prism to the Home Screen (Share → Add to Home Screen) and
          open it from there.
        </span>
      ) : state === "blocked" ? (
        <span>Notifications are blocked for this site in this browser&apos;s settings.</span>
      ) : state === "on" ? (
        <>
          <span data-testid="notify-on">🔔 This device gets a notification when a run is done.</span>
          <button type="button" className="text-accent hover:underline" onClick={() => void off()}>
            Turn off
          </button>
        </>
      ) : (
        <button
          type="button"
          className="text-accent hover:underline disabled:opacity-40"
          disabled={state === "working"}
          onClick={() => void on()}
          data-testid="notify-on-button"
        >
          {state === "working" ? "Turning notifications on…" : "Notify this device when a run is done"}
        </button>
      )}
      {note ? <span>{note}</span> : null}
    </div>
  );
}
