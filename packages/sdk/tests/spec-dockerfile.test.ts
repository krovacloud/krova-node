import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { applyDockerfile, DockerfileError, dockerfileToSetup, parseDockerfile, readBakedFile, specHash, validateSpec } from "../src/sandbox.js";

const vectors = JSON.parse(readFileSync(join(import.meta.dirname, "..", "spec", "vectors.json"), "utf8")) as { dockerfile: { cases: DockerfileVector[] } };

interface DockerfileVector {
  name: string;
  dockerfile: string;
  fileContents?: Record<string, string>;
  /** Text the error message must contain, for a Dockerfile that is refused. */
  error?: string;
  image?: string;
  setup?: string;
  files?: { path: string; mode: string }[];
}

const dir = mkdtempSync(join(tmpdir(), "krova-dockerfile-"));
after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, "app.conf"), "listen 80;\n");
mkdirSync(join(dir, "folder"));

const refuse = (text: string, pattern: RegExp) =>
  assert.throws(
    () => parseDockerfile(text),
    (err: unknown) => err instanceof DockerfileError && pattern.test(err.message),
    `expected ${JSON.stringify(text)} to be refused with ${pattern}`,
  );

describe("parseDockerfile", () => {
  it("reads the supported instructions in order", () => {
    const parsed = parseDockerfile(
      [
        "# a comment",
        "",
        "FROM ubuntu-24.04-docker",
        "ARG VERSION=1.2",
        "ENV A=1 B='two words'",
        "ENV LEGACY some legacy value",
        "WORKDIR /srv/app",
        "COPY app.conf conf/app.conf",
        'RUN apt-get update && \\',
        "    apt-get install -y git",
        'RUN ["echo", "exec form"]',
      ].join("\n"),
    );
    assert.deepEqual(parsed, {
      from: "ubuntu-24.04-docker",
      steps: [
        { kind: "arg", name: "VERSION", value: "1.2", line: 4 },
        { kind: "env", name: "A", value: "1", line: 5 },
        { kind: "env", name: "B", value: "two words", line: 5 },
        { kind: "env", name: "LEGACY", value: "some legacy value", line: 6 },
        { kind: "workdir", path: "/srv/app", line: 7 },
        { kind: "copy", src: "app.conf", dest: "/srv/app/conf/app.conf", line: 8 },
        { kind: "run", command: "apt-get update &&     apt-get install -y git", line: 9 },
        { kind: "run", command: ["echo", "exec form"], line: 11 },
      ],
    });
  });

  it("takes instruction names in any case and a Docker tag as a Krova image id", () => {
    assert.equal(parseDockerfile("from ubuntu:24.04\nrun true").from, "ubuntu-24.04");
    assert.equal(parseDockerfile("FROM debian:13").from, "debian-13");
  });

  it("ends a COPY destination with / to mean a folder", () => {
    const p = parseDockerfile("FROM ubuntu-24.04\nCOPY app.conf /etc/app/");
    assert.deepEqual(p.steps[0], { kind: "copy", src: "app.conf", dest: "/etc/app/app.conf", line: 2 });
  });

  it("takes --chmod on COPY", () => {
    const p = parseDockerfile("FROM ubuntu-24.04\nCOPY --chmod=0755 run.sh /usr/local/bin/run.sh");
    assert.deepEqual(p.steps[0], { kind: "copy", src: "run.sh", dest: "/usr/local/bin/run.sh", chmod: "0755", line: 2 });
  });

  it("refuses every instruction outside the subset, naming the line", () => {
    for (const name of ["CMD", "ENTRYPOINT", "EXPOSE", "ADD", "USER", "VOLUME", "LABEL", "HEALTHCHECK", "SHELL", "ONBUILD", "STOPSIGNAL", "MAINTAINER"]) {
      refuse(`FROM ubuntu-24.04\n${name} something`, new RegExp(`line 2.*${name}.*not supported`, "i"));
    }
    refuse("FROM ubuntu-24.04\nFROBNICATE x", /line 2.*FROBNICATE.*not a Dockerfile instruction|FROBNICATE.*not supported/i);
  });

  it("refuses ADD with a URL and says COPY of a file is the way", () => {
    refuse("FROM ubuntu-24.04\nADD https://example.com/a.tgz /a.tgz", /ADD.*not supported/);
  });

  it("refuses a second FROM, a stage name, a platform flag and a missing FROM", () => {
    refuse("FROM ubuntu-24.04\nRUN true\nFROM debian-13", /second FROM|multi-stage/i);
    refuse("FROM ubuntu-24.04 AS build", /multi-stage|AS/);
    refuse("FROM --platform=linux/amd64 ubuntu-24.04", /--platform/);
    refuse("RUN true", /FROM/);
    refuse("ARG X=1\nFROM ubuntu-24.04", /ARG before FROM/i);
    refuse("", /FROM/);
  });

  it("refuses a FROM that is not a Krova image id or a name:tag", () => {
    refuse("FROM scratch/thing", /image/);
    refuse("FROM docker.io/library/ubuntu:24.04", /image/);
    refuse("FROM ubuntu@sha256:abcd", /image/);
  });

  it("refuses RUN flags and heredocs", () => {
    refuse("FROM ubuntu-24.04\nRUN --mount=type=cache,target=/x true", /RUN.*--mount|flag/);
    refuse("FROM ubuntu-24.04\nRUN cat <<EOF\nx\nEOF", /heredoc|here-document/i);
  });

  it("refuses COPY flags other than --chmod, several sources, globs and URLs", () => {
    refuse("FROM ubuntu-24.04\nCOPY --from=build /a /b", /--from/);
    refuse("FROM ubuntu-24.04\nCOPY --chown=1:1 a /b", /--chown/);
    refuse("FROM ubuntu-24.04\nCOPY a b /c/", /one source|several/i);
    refuse("FROM ubuntu-24.04\nCOPY *.conf /c/", /glob|wildcard/i);
    refuse("FROM ubuntu-24.04\nCOPY https://example.com/a /a", /URL/);
    refuse("FROM ubuntu-24.04\nCOPY --chmod=abc a /b", /chmod/);
  });

  it("refuses a COPY after a RUN, because files are written before the RUN steps run", () => {
    refuse("FROM ubuntu-24.04\nRUN true\nCOPY a /b", /COPY after RUN/);
  });

  it("refuses a relative COPY destination when there is no WORKDIR, and a ~ destination", () => {
    refuse("FROM ubuntu-24.04\nCOPY a b", /absolute|WORKDIR/);
    refuse("FROM ubuntu-24.04\nCOPY a ~/b", /absolute/);
  });

  it("refuses variable substitution in ENV, WORKDIR and COPY", () => {
    refuse("FROM ubuntu-24.04\nENV A=$B", /substitution|\$/);
    refuse("FROM ubuntu-24.04\nWORKDIR /srv/${APP}", /substitution|\$/);
    refuse("FROM ubuntu-24.04\nCOPY a /b/$C", /substitution|\$/);
  });

  it("keeps an escaped dollar as a literal dollar", () => {
    const p = parseDockerfile("FROM ubuntu-24.04\nENV PRICE=\\$5");
    assert.deepEqual(p.steps[0], { kind: "env", name: "PRICE", value: "$5", line: 2 });
  });

  it("refuses names that look like secrets in ENV and ARG", () => {
    for (const name of ["API_TOKEN", "DB_PASSWORD", "github_token", "MY_SECRET", "AWS_SECRET_ACCESS_KEY", "STRIPE_API_KEY", "PRIVATE_KEY", "CREDENTIALS"]) {
      refuse(`FROM ubuntu-24.04\nENV ${name}=x`, /secret/i);
      refuse(`FROM ubuntu-24.04\nARG ${name}=x`, /secret/i);
    }
  });

  it("refuses an ARG with no default, a bad name, and an unclosed quote", () => {
    refuse("FROM ubuntu-24.04\nARG VERSION", /default/);
    refuse("FROM ubuntu-24.04\nENV 1BAD=x", /name/);
    refuse("FROM ubuntu-24.04\nENV A='open", /quote/);
  });

  it("refuses parser directives", () => {
    refuse("# syntax=docker/dockerfile:1\nFROM ubuntu-24.04", /directive/);
    refuse("# escape=`\nFROM ubuntu-24.04", /directive/);
  });

  it("resolves a relative WORKDIR against the one before it", () => {
    const p = parseDockerfile("FROM ubuntu-24.04\nWORKDIR /a\nWORKDIR b\nWORKDIR ../c");
    assert.deepEqual(
      p.steps.map((s) => (s.kind === "workdir" ? s.path : "")),
      ["/a", "/a/b", "/a/c"],
    );
  });
});

describe("dockerfileToSetup", () => {
  it("turns the steps into an image, baked files and one setup script", () => {
    const parsed = parseDockerfile(
      ["FROM ubuntu:24.04", "ARG V=3", "ENV A='x y'", "WORKDIR /srv/app", "COPY --chmod=0600 app.conf /etc/app.conf", "RUN echo $A > out", 'RUN ["touch", "it\'s"]'].join("\n"),
    );
    const out = dockerfileToSetup(parsed, { contextDir: dir });
    assert.equal(out.image, "ubuntu-24.04");
    assert.deepEqual(
      out.files.map((f) => ({ path: f.path, mode: f.mode, phase: f.phase, readable: Buffer.from(readBakedFile(f)).toString() })),
      [{ path: "/etc/app.conf", mode: "0600", phase: "setup", readable: "listen 80;\n" }],
    );
    assert.equal(
      out.setup,
      [
        "set -e",
        'cd "$HOME"',
        "export V='3'",
        "export A='x y'",
        "mkdir -p '/srv/app' || { sudo -n mkdir -p '/srv/app' && sudo -n chown \"$(id -u):$(id -g)\" '/srv/app'; }",
        "cd '/srv/app'",
        "(\necho $A > out\n)",
        "(exec 'touch' 'it'\\''s')",
      ].join("\n"),
    );
  });

  it("refuses a COPY of a folder or a missing file", () => {
    assert.throws(() => dockerfileToSetup(parseDockerfile("FROM ubuntu-24.04\nCOPY folder /f/"), { contextDir: dir }), /folder|directory/i);
    assert.throws(() => dockerfileToSetup(parseDockerfile("FROM ubuntu-24.04\nCOPY nope.txt /f/"), { contextDir: dir }), /nope\.txt/);
  });

  it("refuses a COPY source outside the Dockerfile's folder", () => {
    assert.throws(() => dockerfileToSetup(parseDockerfile("FROM ubuntu-24.04\nCOPY ../x /f/x"), { contextDir: dir }), /outside the folder/);
  });
});

describe("applyDockerfile", () => {
  const base = () => validateSpec({ version: 1, name: "demo" }).spec;

  it("puts the Dockerfile's image, files and setup into the spec", () => {
    const spec = applyDockerfile(base(), "FROM debian:13\nRUN apt-get update", { contextDir: dir });
    assert.equal(spec.image, "debian-13");
    assert.match(String(spec.setup), /apt-get update/);
    assert.ok(specHash(spec).startsWith("h1-"));
  });

  it("changes the hash when a RUN line changes, and not when only a comment does", () => {
    const a = specHash(applyDockerfile(base(), "FROM ubuntu-24.04\nRUN one", { contextDir: dir }));
    const b = specHash(applyDockerfile(base(), "FROM ubuntu-24.04\nRUN two", { contextDir: dir }));
    const c = specHash(applyDockerfile(base(), "# a comment\nFROM ubuntu-24.04\n\nRUN one", { contextDir: dir }));
    assert.notEqual(a, b);
    assert.equal(a, c);
  });

  it("refuses a spec that already has a setup, setupEnv, baked files or a template", () => {
    const text = "FROM ubuntu-24.04\nRUN true";
    for (const extra of [{ setup: "true" }, { setupEnv: { A: "1" } }, { files: [{ path: "/x", content: "y", phase: "setup" }] }, { template: "snap_1" }]) {
      const spec = validateSpec({ version: 1, name: "demo", ...extra }).spec;
      assert.throws(() => applyDockerfile(spec, text, { contextDir: dir }), /Dockerfile/);
    }
  });
});

describe("Dockerfile vectors (shared with the Python port)", () => {
  for (const c of vectors.dockerfile.cases) {
    it(c.name, () => {
      const context = mkdtempSync(join(tmpdir(), "krova-dockerfile-vector-"));
      try {
        for (const [name, text] of Object.entries(c.fileContents ?? {})) writeFileSync(join(context, name), text);
        if (c.error !== undefined) {
          const expected = c.error;
          assert.throws(() => dockerfileToSetup(parseDockerfile(c.dockerfile), { contextDir: context }), (err: unknown) => err instanceof Error && err.message.includes(expected));
          return;
        }
        const out = dockerfileToSetup(parseDockerfile(c.dockerfile), { contextDir: context });
        assert.equal(out.image, c.image);
        assert.equal(out.setup, c.setup);
        assert.deepEqual(
          out.files.map((f) => ({ path: f.path, mode: f.mode })),
          c.files,
        );
      } finally {
        rmSync(context, { recursive: true, force: true });
      }
    });
  }
});
