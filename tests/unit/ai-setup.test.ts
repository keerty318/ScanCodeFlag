// @vitest-environment node
import { describe, expect, it } from "vitest";
import { aiStatusFrom, aiWarningFor, providerSetupText } from "@/domain/ai/setup";
import { createAiService } from "@/lib/ai";
import { parseServerEnv } from "@/lib/env/server";

describe("AI setup diagnosis", () => {
  it("names the exact missing variables, never their values", () => {
    const missing = createAiService(parseServerEnv({})).setup;
    expect(missing).toEqual({
      configured: false,
      missing: ["AI_PROVIDER_API_KEY"],
      optional: [
        { name: "AI_PROVIDER_BASE_URL", default: "https://api.openai.com/v1" },
        { name: "AI_PROVIDER_MODEL", default: "gpt-4o-mini" },
      ],
    });
    const configured = createAiService(parseServerEnv({ AI_PROVIDER_API_KEY: "sk-test-secret-value", AI_PROVIDER_MODEL: "my-model" })).setup;
    expect(configured).toEqual({ configured: true, missing: [], optional: [{ name: "AI_PROVIDER_BASE_URL", default: "https://api.openai.com/v1" }] });
    expect(JSON.stringify(configured)).not.toContain("sk-test-secret-value");
    expect(providerSetupText(configured)).toBe("An AI provider is configured on the server.");
  });

  it("explains both layers: the organization setting and the server provider", () => {
    const noKey = createAiService(parseServerEnv({})).setup;
    const withKey = createAiService(parseServerEnv({ AI_PROVIDER_API_KEY: "sk-x" })).setup;

    const off = aiWarningFor({ orgEnabled: false, provider: noKey })!;
    expect(off.code).toBe("AI_DISABLED");
    expect(off.message).toContain("Settings → AI explanations");
    expect(off.message).toContain("set AI_PROVIDER_API_KEY in the server environment");
    expect(off.message).toContain("Deterministic findings were kept.");

    expect(aiWarningFor({ orgEnabled: false, provider: withKey })!.message).toContain("An AI provider is configured on the server.");
    const unavailable = aiWarningFor({ orgEnabled: true, provider: noKey })!;
    expect(unavailable).toMatchObject({ code: "AI_UNAVAILABLE", message: expect.stringContaining("AI_PROVIDER_API_KEY") });
    expect(aiWarningFor({ orgEnabled: true, provider: withKey })).toBeNull();
    expect(aiStatusFrom({ orgEnabled: true, provider: withKey })).toBe("enabled");
  });
});
