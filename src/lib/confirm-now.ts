/**
 * The browser's own confirmation. null when it answered "no" at once: its dialogs are switched off for this page, so
 * the question is asked in the page instead of doing nothing silently.
 */
export function confirmNow(question: string): boolean | null {
  const asked = performance.now();
  if (window.confirm(question)) return true;
  return performance.now() - asked < 40 ? null : false;
}
