// Prism Studio's notifications (docs/run-notifications.md): shows a push the generation worker sends when a long run
// is done, and opens its page when tapped. Nothing else: no caching, no offline pages.
self.addEventListener("push", (event) => {
  let m = { title: "Prism Studio", body: "", url: "/" };
  try {
    m = { ...m, ...event.data.json() };
  } catch {
    /* an empty or unreadable push still says something */
  }
  event.waitUntil(
    self.registration.showNotification(m.title, {
      body: m.body,
      data: { url: m.url },
      tag: m.url,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin).toString();
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of open) if (c.url === url && "focus" in c) return c.focus();
      return self.clients.openWindow(url);
    })(),
  );
});
