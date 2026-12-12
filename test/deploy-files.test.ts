import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { parse } from "yaml";

const read = (path: string) =>
  readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const dockerfile = read("Dockerfile");
const compose = parse(read("docker-compose.yml")) as {
  services: Record<
    string,
    {
      image?: string;
      pull_policy?: string;
      build?: { context?: string; args?: object };
    }
  >;
};

test("SOURCE_COMMIT from compose:up reaches the image build", () => {
  const build = dockerfile.slice(0, dockerfile.indexOf("AS runtime"));
  const arg = build.search(/^ARG SOURCE_COMMIT$/m);
  assert.ok(arg > 0, "the build stage declares ARG SOURCE_COMMIT");
  assert.ok(arg < build.indexOf("RUN npm run build"));
  for (const service of Object.values(compose.services))
    assert.deepEqual(service.build?.args, {
      SOURCE_COMMIT: "${SOURCE_COMMIT:-}",
    });
  assert.match(read("scripts/compose-up.sh"), /export SOURCE_COMMIT=/);
});

// Compose builds a tag once when every service declares the same build for it.
test("compose builds one image and every service runs it", () => {
  const [first, ...rest] = Object.values(compose.services);
  assert.ok(first?.image);
  assert.equal(first.pull_policy, "build");
  assert.ok(first.build);
  for (const service of rest) {
    assert.equal(service.image, first.image);
    assert.equal(service.pull_policy, "build");
    assert.deepEqual(service.build, first.build);
  }
});

test("npm run build compiles src only, and tsc --noEmit still checks the tests", () => {
  const pkg = JSON.parse(read("package.json")) as {
    scripts: Record<string, string>;
  };
  assert.match(pkg.scripts.build, /^tsc -p tsconfig\.build\.json /);
  assert.equal(pkg.scripts.check, "tsc --noEmit");
  const build = JSON.parse(read("tsconfig.build.json")) as {
    extends?: string;
    include: string[];
  };
  assert.equal(build.extends, "./tsconfig.json");
  assert.ok(build.include.every((glob) => glob.startsWith("src/")));
  const base = JSON.parse(read("tsconfig.json")) as { include: string[] };
  assert.ok(base.include.includes("test/**/*.ts"));
  assert.match(dockerfile, /^COPY tsconfig\.json tsconfig\.build\.json \.\/$/m);
});

test("the Docker context leaves out docs, assets and tests, which no COPY uses", () => {
  const ignored = read(".dockerignore").split("\n");
  for (const path of ["docs", "assets", "test"]) {
    assert.ok(ignored.includes(path), `${path} is in .dockerignore`);
    const copies = dockerfile
      .split("\n")
      .filter((line) => /^COPY /.test(line) && !/--from=/.test(line));
    for (const line of copies)
      assert.ok(
        !line.split(/\s+/).some((word) => word.startsWith(`${path}/`)),
        line,
      );
  }
});

test(".agents/skills/search/SKILL.md links to the search skill", () => {
  const link = new URL("../.agents/skills/search/SKILL.md", import.meta.url);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(statSync(link).isFile(), true);
  assert.equal(readFileSync(link, "utf8"), read("skills/search/SKILL.md"));
});

test("deploy diagnostics recognize placeholders without printing values", () => {
  const mask = read("scripts/diagnose-tg-deploy.sh").match(
    /^mask_env\(\) \{[^]*?^\}/m,
  );
  assert.ok(mask);
  const result = execFileSync("bash", ["-c", mask[0] + "\nmask_env"], {
    input: "A=replace_with_example\nB=REPLACE_WITH_EXAMPLE\nC=\nD=sample\n",
    encoding: "utf8",
  });
  assert.equal(result, "A=PLACEHOLDER\nB=PLACEHOLDER\nC=VAZIO\nD=definido\n");
});
