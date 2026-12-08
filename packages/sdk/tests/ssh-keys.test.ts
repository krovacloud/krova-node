import assert from "node:assert/strict";
import { test } from "node:test";
import ssh2 from "ssh2";
import { generateEd25519KeyPair, MAX_KEY_ATTEMPTS } from "../src/ssh-keys.js";

// A public key as ssh2's generator sometimes writes it: the key blob is one byte short (the length
// field says 31, not 32), and ssh2's own parser rejects it. Taken from a real run of the generator.
const SHORT_PUBLIC = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAH4HO9X4ahUZFa4qXNvU4x7ufCTmk+Cg+N4kBS/soWWg=";

test("the short public key really is one ssh2 cannot read", () => {
  assert.ok(ssh2.utils.parseKey(SHORT_PUBLIC) instanceof Error);
});

test("generateEd25519KeyPair skips a pair whose public key is short and returns the next good one", () => {
  const good = ssh2.utils.generateKeyPairSync("ed25519");
  const handed = [{ private: "bad private", public: SHORT_PUBLIC }, good];
  let calls = 0;
  const pair = generateEd25519KeyPair(() => {
    calls++;
    return handed.shift() as { private: string; public: string };
  });
  assert.equal(calls, 2);
  assert.equal(pair, good);
  assert.ok(!(ssh2.utils.parseKey(pair.public) instanceof Error));
  assert.ok(!(ssh2.utils.parseKey(pair.private) instanceof Error));
});

test("generateEd25519KeyPair gives up with an error when every pair is bad", () => {
  let calls = 0;
  assert.throws(
    () =>
      generateEd25519KeyPair(() => {
        calls++;
        return { private: "x", public: SHORT_PUBLIC };
      }),
    /Could not generate an SSH key/,
  );
  assert.equal(calls, MAX_KEY_ATTEMPTS);
});

test("generateEd25519KeyPair with ssh2's own generator returns a pair that parses", () => {
  const pair = generateEd25519KeyPair();
  assert.match(pair.public, /^ssh-ed25519 /);
  assert.ok(!(ssh2.utils.parseKey(pair.public) instanceof Error));
});
