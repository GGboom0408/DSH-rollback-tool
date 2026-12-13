/**
 * A local stand-in for `defineTool` from `@deepseek-ai/dsh-tools`.
 *
 * That package ships inside the Harness installation and cannot be imported from a
 * plugin that is linked into the profile: module resolution from the profile tree
 * and from a workspace checkout both return MODULE_NOT_FOUND, even though the tools
 * registry itself works fine at runtime. `dsh-ops` solves the same problem by
 * registering plain objects, so this module does the one transformation that
 * mattered — shorthand parameter maps into JSON Schema — and nothing else.
 *
 * Shorthand accepted per parameter:
 *   { type: 'string', description: '...' }
 *   { type: 'string', required: true, description: '...' }
 */

/** Convert a shorthand parameter map into a JSON Schema object. */
export function parametersToSchema(parameters) {
  const properties = {};
  const required = [];
  for (const [name, spec] of Object.entries(parameters || {})) {
    if (!spec || typeof spec !== 'object') continue;
    const { required: isRequired, ...rest } = spec;
    properties[name] = rest;
    if (isRequired) required.push(name);
  }
  const schema = { type: 'object', properties, additionalProperties: false };
  if (required.length) schema.required = required;
  return schema;
}

/** Identity-plus-schema helper; keeps call sites identical to `defineTool`. */
export function defineTool(spec) {
  return { ...spec, parameters: parametersToSchema(spec.parameters) };
}
