// Test helper: addresses as the hub assigns them (docs/DESIGN.md §7, "Address
// names") — the slug of the title plus a suffix from the session ID. Tests of
// the naming itself pin literal values in tests/address-names.test.ts.
import { addressName } from "../src/core/address.ts";

export { addressName };

/** The canonical address of a session: `IP:PORT/<slug>-<suffix>`. */
export function addressOf(serverKey: string, title: string | undefined, sessionID: string): string {
  return `${serverKey}/${addressName(title, sessionID)}`;
}
