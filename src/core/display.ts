// Display fields come from the members: session titles, agent names, host
// names, shell names; labels come from the configuration. They are shown to
// every agent in the fleet, so they are text and never control: a title with a
// line break cannot forge a line of a listing, and one with an escape
// sequence cannot drive a terminal. Pure logic - no I/O.

/** Control characters (C0, DEL, C1), line and paragraph separators, zero-width and bidirectional overrides, the byte order mark. */
const CONTROL =
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

/**
 * A value as display text: every control or direction character is shown as
 * its escape (`\u000a`), everything else is kept as it is.
 */
export function display(value: string): string {
  return value.replace(CONTROL, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
