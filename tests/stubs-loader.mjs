export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@earendil-works/pi-coding-agent") {
    return { url: new URL("./stubs/pi-coding-agent.mjs", import.meta.url).href, shortCircuit: true };
  }
  if (specifier === "@earendil-works/pi-tui") {
    return { url: new URL("./stubs/pi-tui.mjs", import.meta.url).href, shortCircuit: true };
  }
  if (specifier === "typebox") {
    return { url: new URL("./stubs/typebox.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
