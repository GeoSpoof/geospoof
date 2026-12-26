/**
 * The seed event's name. Its own module so the injected script imports the
 * name without the catalog's zone and locale lists.
 */

/** Suffix added to the per-build `EVENT_NAME` for seed events. */
export const SEED_EVENT_SUFFIX = "_s";

/** The seed event's name for a build's `EVENT_NAME`. */
export function seedEventName(eventName: string): string {
  return eventName + SEED_EVENT_SUFFIX;
}
