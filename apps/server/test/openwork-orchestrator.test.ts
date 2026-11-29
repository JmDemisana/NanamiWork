import { expect, test } from "bun:test";
import { OpenWorkOrchestrator } from "../src/opencode-plugins/openwork-orchestrator.js";

test("exports only plugin factory functions", async () => {
  const mod = await import("../src/opencode-plugins/openwork-orchestrator.js");
  const entries = Object.entries(mod);
  expect(entries.length).toBeGreaterThan(0);
  for (const [, value] of entries) {
    expect(typeof value).toBe("function");
  }
});

test("enforces read-only planning phase and unlocks on exit_plan_mode", async () => {
  const plugin = await OpenWorkOrchestrator();
  const output = { system: ["[NANAMI_ORCHESTRATOR_PLAN_PHASE]\nPlan this."] };

  await plugin["experimental.chat.system.transform"]({ sessionID: "ses_plan" }, output);
  expect(output.system.some((entry) => entry.includes("Planning Model in NanamiWork Orchestrator mode"))).toBe(true);

  await expect(
    plugin["tool.execute.before"]({ tool: "edit", sessionID: "ses_plan" }, { args: {} }),
  ).rejects.toThrow(/blocked during Orchestrator Planning Phase/);

  await expect(
    plugin["tool.execute.before"]({ tool: "notebook_edit", sessionID: "ses_plan" }, { args: {} }),
  ).rejects.toThrow(/blocked during Orchestrator Planning Phase/);

  await expect(
    plugin["tool.execute.before"]({ tool: "read", sessionID: "ses_plan" }, { args: {} }),
  ).resolves.toBeUndefined();

  const handoffRaw = await plugin.tool.exit_plan_mode.execute(
    { plan: "Step 1: edit file" },
    { sessionID: "ses_plan" },
  );
  const handoff = JSON.parse(handoffRaw);
  expect(handoff).toEqual({
    ok: true,
    handoff: "execution",
    plan: "Step 1: edit file",
  });

  await expect(
    plugin["tool.execute.before"]({ tool: "edit", sessionID: "ses_plan" }, { args: {} }),
  ).resolves.toBeUndefined();
});
