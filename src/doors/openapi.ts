// the HTTP door as an OpenAPI 3.1 document: one POST path per action this caller may run, its
// input as the request body's JSON Schema, and the { result }, { job } and { error } envelopes.
// Built from the same catalog the CLI and the browser client read, so it never lists more
import type { CatalogEntry, Door, JsonSchema } from "../core.ts";

export interface OpenApiInfo {
  /** the app's name, the document's title */
  title: string;
  /** default 1.0.0 */
  version?: string;
  description?: string;
  /** where the paths start, base included: http://localhost:3000/kit */
  url?: string;
  /** whether callers sign in, so the document names a bearer key */
  signIn?: boolean;
}

/** OpenAPI 3.1's own schema dialect, so a schema in it needs no `$schema` of its own */
const DIALECT = "https://json-schema.org/draft/2020-12/schema";

const json = (schema: unknown) => ({ "application/json": { schema } });

const ERROR = {
  type: "object",
  properties: {
    error: {
      type: "object",
      properties: {
        code: { type: "string", description: "a short machine-readable reason, like invalid_input" },
        message: { type: "string" },
        issues: { description: "validation issues, for invalid_input" },
      },
      required: ["code", "message"],
    },
  },
  required: ["error"],
};

const JOB = {
  type: "object",
  properties: {
    id: { type: "string" },
    action: { type: "string" },
    state: { type: "string", enum: ["running", "done", "failed"] },
    started: { type: "string", format: "date-time" },
    finished: { type: "string", format: "date-time" },
  },
  required: ["id", "action", "state", "started"],
};

function bodySchema(entry: CatalogEntry): JsonSchema {
  const { $schema, ...rest } = entry.inputSchema;
  return $schema === undefined || $schema === DIALECT ? rest : entry.inputSchema;
}

function operation(entry: CatalogEntry): Record<string, unknown> {
  const schema = bodySchema(entry);
  const op: Record<string, unknown> = {
    operationId: entry.tool,
    summary: entry.summary,
    tags: [entry.area],
  };
  if (entry.long) {
    op.description =
      "Long: answers 202 with a job at once instead of the result. Read the job with POST /api/actions/job.get " +
      "until its state is done or failed.";
  }
  // an empty body counts as {}, so the body is required only when the input has required fields
  op.requestBody = { required: (schema.required?.length ?? 0) > 0, content: json(schema) };
  op.responses = entry.long
    ? {
        "202": {
          description: "Started as a job",
          content: json({
            type: "object",
            properties: { job: { $ref: "#/components/schemas/Job" } },
            required: ["job"],
          }),
        },
        default: { description: "Refused or failed", content: json({ $ref: "#/components/schemas/Error" }) },
      }
    : {
        "200": {
          description: entry.mutates ? "Done; the action's result" : "The action's result",
          content: json({ type: "object", properties: { result: {} }, required: ["result"] }),
        },
        default: { description: "Refused or failed", content: json({ $ref: "#/components/schemas/Error" }) },
      };
  return op;
}

/** the OpenAPI document of what this caller may run through this door */
export function openapi(door: Door, caller: unknown, info: OpenApiInfo): Record<string, unknown> {
  const entries = door.catalog(caller);
  const paths: Record<string, unknown> = {
    "/api/actions": {
      get: {
        operationId: "actions",
        summary: "The actions this caller may run, with their input schemas",
        tags: ["catalog"],
        responses: {
          "200": {
            description: "The catalog",
            content: json({
              type: "object",
              properties: { app: { type: "string" }, actions: { type: "array", items: { type: "object" } } },
              required: ["app", "actions"],
            }),
          },
        },
      },
    },
  };
  for (const entry of entries) {
    paths[`/api/actions/${encodeURIComponent(entry.name)}`] = { post: operation(entry) };
  }
  const schemas: Record<string, unknown> = { Error: ERROR };
  if (entries.some((e) => e.long)) schemas.Job = JOB;
  const doc: Record<string, unknown> = {
    openapi: "3.1.0",
    info: {
      title: info.title,
      version: info.version ?? "1.0.0",
      ...(info.description ? { description: info.description } : {}),
    },
  };
  if (info.url) doc.servers = [{ url: info.url }];
  doc.paths = paths;
  doc.components = info.signIn
    ? { schemas, securitySchemes: { key: { type: "http", scheme: "bearer" } } }
    : { schemas };
  if (info.signIn) doc.security = [{ key: [] }];
  return doc;
}
