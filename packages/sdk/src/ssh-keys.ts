/**
 * Make an ed25519 key pair for SSH that ssh2 can read back.
 *
 * ssh2 1.x's `utils.generateKeyPairSync("ed25519")` sometimes (about 6 times in 1000, 12 of 2000
 * measured) wrote a public key one byte short, and ssh2's parser then rejected it with "Malformed
 * OpenSSH public key". Such a key can never log in. ssh2 2.0.0 fixed the generator (no bad pair in
 * 20,000 tries). This still makes another pair until the public half parses, as a cheap guard, so a
 * Cube is never created with a key that cannot be used.
 */
import ssh2 from "ssh2";

const { utils } = ssh2;

/** An OpenSSH private key and its `.pub` line. */
export interface Ed25519KeyPair {
  private: string;
  public: string;
}

/** Tries before it gives up. A bad pair is rare, so more than a few in a row means something else is wrong. */
export const MAX_KEY_ATTEMPTS = 50;

/**
 * A fresh ed25519 key pair whose public half ssh2 can parse.
 * `generate` is the source of pairs; the default is ssh2's generator. It is a parameter so a test can feed it a bad pair.
 */
export function generateEd25519KeyPair(
  generate: () => Ed25519KeyPair = () => utils.generateKeyPairSync("ed25519"),
): Ed25519KeyPair {
  for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS; attempt++) {
    const pair = generate();
    if (!(utils.parseKey(pair.public) instanceof Error)) return pair;
  }
  throw new Error("Could not generate an SSH key that can be read back.");
}
