import ssh2 from "ssh2";

const { utils } = ssh2;

/**
 * An ed25519 pair that ssh2 can read back, public half and private half. `generateKeyPairSync`
 * now and then returns one it cannot ("Malformed OpenSSH public key"), which made a test run
 * fail at random. Try again until it reads.
 */
export function freshKeyPair(): {
  pair: ReturnType<typeof utils.generateKeyPairSync>;
  parsed: Exclude<ReturnType<typeof utils.parseKey>, Error>;
} {
  let last: unknown;
  for (let i = 0; i < 20; i += 1) {
    const pair = utils.generateKeyPairSync("ed25519");
    const parsed = utils.parseKey(pair.public);
    if (!(parsed instanceof Error) && !(utils.parseKey(pair.private) instanceof Error)) return { pair, parsed };
    last = parsed;
  }
  throw last;
}
