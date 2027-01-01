import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");

describe("functions/.gitignore", () => {
  const rules = readFileSync(join(root, "functions", ".gitignore"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

  it("ignores the compiled output with an anchored pattern", () => {
    expect(rules).toContain("/lib/");
  });

  it("does not ignore functions/src/lib (an unanchored lib/ would)", () => {
    expect(rules).not.toContain("lib/");
    expect(rules).not.toContain("lib");
  });
});

describe(".gitignore", () => {
  const rules = readFileSync(join(root, ".gitignore"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

  it("never commits private keys, env files or emulator data exports", () => {
    expect(rules).toEqual(expect.arrayContaining(["*.pem", ".env*", "firebase-export-*/"]));
  });
});

describe("Cloud Functions runtime", () => {
  it("pins Node 24 (GA in the Firebase CLI, matches the root engines and local Node)", () => {
    const functions = JSON.parse(readFileSync(join(root, "functions", "package.json"), "utf8"));
    const app = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(functions.engines.node).toBe("24");
    expect(functions.devDependencies["@types/node"]).toMatch(/^\^24\./);
    expect(app.engines.node).toBe(">=22");
  });
});

describe("dev-with-emulators", () => {
  it("raises the Functions discovery timeout for cold starts", () => {
    const script = readFileSync(join(root, "scripts", "dev-with-emulators.mjs"), "utf8");
    expect(script).toMatch(/FUNCTIONS_DISCOVERY_TIMEOUT/);
  });
});
