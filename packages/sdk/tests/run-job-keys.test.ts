import assert from "node:assert/strict";
import { test } from "node:test";
import ssh2 from "ssh2";
import { generateJobKeyPair } from "../src/run-job.js";

// ssh2's own ed25519 generator writes a public key one byte short about 6 times in 1000, and a
// key like that can never log in. A job key must always be one that parses.
test("generateJobKeyPair never returns a key that ssh2 cannot read back", () => {
  for (let i = 0; i < 3000; i++) {
    const pair = generateJobKeyPair();
    assert.ok(!(ssh2.utils.parseKey(pair.public) instanceof Error), `public key ${i}: ${pair.public}`);
    assert.ok(!(ssh2.utils.parseKey(pair.private) instanceof Error), `private key ${i}`);
  }
});
