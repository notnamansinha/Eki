import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";

type Operation = {
  parameters?: { name: string; in: string; required?: boolean; schema: { type?: string } }[];
  responses: Record<string, {
    content?: Record<string, { schema: object }>;
    headers?: Record<string, { schema: object }>;
  }>;
};
export const spec = JSON.parse(readFileSync(resolve(__dirname, "../openapi.json"), "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, object> };
};
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const validators = new Map<string, ReturnType<typeof ajv.compile>>();

export function assertSchema(schema: object, value: unknown): void {
  const key = JSON.stringify(schema);
  let validate = validators.get(key);
  if (!validate) {
    validate = ajv.compile({ ...schema, components: spec.components });
    validators.set(key, validate);
  }
  if (!validate(value)) throw new Error(`OpenAPI schema mismatch: ${ajv.errorsText(validate.errors)}`);
}

/**
 * Assert that every query parameter on a concrete URL is documented for the
 * operation and matches its schema (numeric types are parsed from the string),
 * and that required ones are present. Opt-in: contractFetch validates only
 * responses, because negative tests deliberately send undocumented queries.
 */
export function assertQuery(method: string, template: string, input: string | URL): void {
  const operation = spec.paths[template]?.[method.toLowerCase()];
  if (!operation) throw new Error(`Undocumented operation ${method} ${template}`);
  const declared = new Map((operation.parameters ?? []).filter(parameter => parameter.in === "query").map(parameter => [parameter.name, parameter]));
  const { searchParams } = new URL(input);
  for (const [name, raw] of searchParams) {
    const parameter = declared.get(name);
    if (!parameter) throw new Error(`Undocumented query parameter ${name} for ${method} ${template}`);
    // Ajv runs non-strict, so NaN would pass as a number; a non-numeric string stays a string and fails.
    const numeric = parameter.schema.type === "number" || parameter.schema.type === "integer";
    const parsed = raw.trim() ? Number(raw) : Number.NaN;
    assertSchema(parameter.schema, numeric && Number.isFinite(parsed) ? parsed : raw);
  }
  for (const [name, parameter] of declared) {
    if (parameter.required && !searchParams.has(name)) throw new Error(`Missing required query parameter ${name} for ${method} ${template}`);
  }
}

/** Validate real HTTP responses without consuming the body used by assertions. */
export async function assertResponse(method: string, template: string, response: Response): Promise<Response> {
  const operation = spec.paths[template]?.[method.toLowerCase()];
  if (!operation) throw new Error(`Undocumented operation ${method} ${template}`);
  const expected = operation.responses[String(response.status)];
  if (!expected) throw new Error(`Undocumented status ${response.status} for ${method} ${template}`);
  if (response.status === 204) {
    if (await response.clone().text()) throw new Error("204 response contained a body");
  } else {
    if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("Expected JSON content type");
    assertSchema(expected.content!["application/json"].schema, await response.clone().json());
  }
  for (const [name, header] of Object.entries(expected.headers ?? {})) {
    const value = response.headers.get(name);
    if (value !== null) assertSchema(header.schema, value);
  }
  return response;
}

const networkFetch = globalThis.fetch;
/** Match concrete URLs to the published templates, then assert status/body. */
export async function contractFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const method = init?.method ?? "GET";
  const template = Object.keys(spec.paths)
    // Static resources precede parameter resources in Express (e.g. /lock).
    .sort((left, right) => (left.match(/\{/g)?.length ?? 0) - (right.match(/\{/g)?.length ?? 0))
    .find(path => {
    const pattern = path.split("/").map(segment => segment.startsWith("{") ? "[^/]+" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/");
    return new RegExp(`^${pattern}/?$`).test(url.pathname) && spec.paths[path][method.toLowerCase()];
  });
  if (!template) throw new Error(`Undocumented request ${method} ${url.pathname}`);
  return assertResponse(method, template, await networkFetch(input, init));
}
