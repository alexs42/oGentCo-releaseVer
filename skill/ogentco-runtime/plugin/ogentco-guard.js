// oGentCo guard: OpenCode loads this file (named as file://… in the run's OPENCODE_CONFIG_CONTENT
// plugin list). The implementation lives beside the policy in ../scripts/ogentco-guard-impl.mjs so
// the offline test harness can load the same code. OpenCode's Bun runtime resolves the relative import.
import { createHooks } from "../scripts/ogentco-guard-impl.mjs";

export const OGentCoGuard = async () => createHooks(process.env);
