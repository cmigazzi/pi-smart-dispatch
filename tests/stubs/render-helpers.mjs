// Text of a rendered component. The huge default width avoids wrapping, so output matches the raw text.
export function rendered(component, width = 10000) {
  if (component && typeof component.render === "function") return component.render(width).join("\n");
  return component.text;
}
