/**
 * When the user last changed each popup control, so a settings reload can
 * tell which controls changed after it asked the background for settings.
 *
 * A reload's snapshot can be answered after such a change with the value the
 * setting had before it (the change's own write hasn't landed yet), and
 * reflecting it would put the control back while the stored setting follows
 * the user. Location Protection reloads the popup once its write and the
 * injection into open tabs finish, which can take seconds with many tabs.
 */
let changes = 0;
const lastChange = new WeakMap<EventTarget, number>();
document.addEventListener(
  "change",
  (e) => {
    if (e.target) lastChange.set(e.target, ++changes);
  },
  true
);
/** A mark to pass to {@link changedSince}, taken before a reload asks for settings. */
export function userChangeMark(): number {
  return changes;
}
/** Whether the user changed `el` after `mark` was taken. */
export function changedSince(el: EventTarget | null, mark: number): boolean {
  return el !== null && (lastChange.get(el) ?? 0) > mark;
}
