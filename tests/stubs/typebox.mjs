function schema(type, opts = {}) {
  return { type, ...opts };
}
export const Type = {
  Object: (properties, opts = {}) => schema("object", { ...opts, properties }),
  String: (opts = {}) => schema("string", opts),
  Number: (opts = {}) => schema("number", opts),
  Array: (items, opts = {}) => schema("array", { ...opts, items }),
  Optional: (s) => s,
  Literal: (value, opts = {}) => ({ ...opts, const: value, type: typeof value }),
  Union: (anyOf, opts = {}) => ({ ...opts, anyOf }),
};
