export const CONFIG_DIR_NAME = ".pi";
export function getAgentDir() {
  return process.env.SMART_DISPATCH_TEST_AGENT_DIR ?? "/nonexistent-agent-dir";
}
