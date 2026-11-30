// the notes app as a stdio MCP server, the way an app ships one: `node stdio-notes.ts`. It logs
// to stderr, since stdout carries the protocol
import { stdio } from "../../src/doors/index.ts";
import { ActionError } from "../../src/index.ts";
import { notesRegistry } from "./notes.ts";

const reg = notesRegistry({
  allow(def, caller) {
    if (def.name === "note.fail" && caller !== "admin")
      throw new ActionError(403, "admin_only", "only an admin may fail on purpose");
  },
});
const server = stdio(reg, {
  name: "notes",
  version: "3.0.0",
  instructions: "Notes: add with note_add, read with note_list.",
  caller: process.env.NOTES_CALLER ?? "ada",
});
console.error("notes on stdio");
await server.closed;
