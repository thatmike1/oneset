// the files the doors serve: the CLI and the browser client with the app's name and address
// filled in, the skill generated from the MCP door's tools, and the setup page
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { type CatalogEntry, JOB_WAIT_DEFAULT } from "../core.ts";

/** the kit's own guidance for long actions, in MCP's instructions and the skill */
export const LONG_GUIDE =
  "Some tools are long (their description says so): they answer at once with a job id instead of " +
  `the result. Start it, then read it with job_get, which waits up to ${JOB_WAIT_DEFAULT} s per call; ` +
  "call it again while the state is running. A job's result or error stays readable for an hour.";

/** the app's name as a file, command and MCP server name: lowercase, dashes */
export function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) throw new Error(`oneset: the app name "${name}" has no letters or digits to name the CLI with`);
  return slug;
}

/** the prefix of the CLI's env vars: NOTES for NOTES_URL and NOTES_KEY */
export const envPrefixOf = (slug: string): string => slug.toUpperCase().replaceAll("-", "_");

const templates = new Map<string, string>();
function template(file: string): string {
  let text = templates.get(file);
  if (text === undefined) {
    text = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
    templates.set(file, text);
  }
  return text;
}

/** swaps the line after `// oneset:settings` for the served settings */
function fill(file: string, constName: string, settings: Record<string, string>): string {
  const marker = "// oneset:settings\n";
  const text = template(file);
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`oneset: ${file} has lost its settings marker`);
  const lineStart = at + marker.length;
  const lineEnd = text.indexOf("\n", lineStart);
  return `${text.slice(0, lineStart)}const ${constName} = ${JSON.stringify(settings)};${text.slice(lineEnd)}`;
}

export interface AppInfo {
  name: string;
  slug: string;
  /** where the kit's paths start, base included: http://localhost:3000/kit */
  url: string;
  /** whether the app signs callers in, so agents need a key */
  signIn: boolean;
  instructions?: string;
  when?: string;
}

export function cliSource(app: AppInfo): string {
  return fill("cli.mjs", "APP", { name: app.name, slug: app.slug, url: app.url, env: envPrefixOf(app.slug) });
}

export function browserSource(app: AppInfo): string {
  return fill("browser.js", "SETTINGS", { url: app.url });
}

/** a word as the shell reads it back unchanged: as is when it is plainly safe, else single-quoted */
export function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;
}

export function setupLines(app: AppInfo) {
  const key = app.signIn;
  const at = (path: string) => shellWord(`${app.url}${path}`);
  // user scope: without it Claude Code adds the server only for the folder the terminal is in
  const add = `claude mcp add --scope user --transport http ${app.slug} ${at("/mcp")}`;
  const mcp = key ? `${add} --header "Authorization: Bearer <agent key>"` : add;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        [app.slug]: {
          type: "http",
          url: `${app.url}/mcp`,
          ...(key ? { headers: { Authorization: "Bearer <agent key>" } } : {}),
        },
      },
    },
    null,
    2,
  );
  const auth = key ? ' -H "Authorization: Bearer <agent key>"' : "";
  const cli =
    `mkdir -p ~/.local/bin && curl -fsSL ${at(`/cli/${app.slug}.mjs`)} -o ~/.local/bin/${app.slug} ` +
    `&& chmod +x ~/.local/bin/${app.slug}${key ? ` && ${app.slug} login ${at("")} "<agent key>"` : ""}`;
  const skill =
    `mkdir -p ~/.claude/skills/${app.slug} && curl -fsSL${auth} ${at("/skill/SKILL.md")} ` +
    `-o ~/.claude/skills/${app.slug}/SKILL.md`;
  const openapi = `curl -fsSL${auth} ${at("/api/openapi.json")}`;
  return { mcp, mcpJson, cli, skill, openapi };
}

export function skillMarkdown(app: AppInfo, tools: CatalogEntry[]): string {
  const description = app.when
    ? `${app.name}: ${app.when}`
    : `${app.name}'s actions, for its people and their agents.`;
  const lines = setupLines(app);
  // one spelling throughout: the CLI takes the tool name as well as the dotted one
  const list = tools
    .map((t) => `- \`${t.tool}\` (CLI \`${app.slug} ${t.tool}\`): ${t.summary}${t.long ? " (long)" : ""}`)
    .join("\n");
  const long = tools.some((t) => t.long)
    ? `\n## Long actions\n\n${LONG_GUIDE} The CLI waits for the result by itself; \`--no-wait\` prints the job instead.\n`
    : "";
  return `---
name: ${app.slug}
description: ${JSON.stringify(description)}
---

# ${app.name}

${app.instructions ? `${app.instructions}\n\n` : ""}## How to reach it

- MCP server \`${app.slug}\`, tools named like \`${tools[0]?.tool ?? "area_action"}\`. If it is missing: \`${lines.mcp}\`
- Otherwise the CLI: \`${app.slug} <tool> --field value\`, with the same tool names (\`${app.slug} actions\` lists them, \`${app.slug} help <tool>\` shows the fields). Install: \`${lines.cli}\`

## Tools

${list || "(none for this caller)"}
${long}`;
}

const escapeHtml = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );

/** the setup page's one script, the copy buttons: the whole text of its element, which the hash covers */
const SETUP_SCRIPT = `
  for (const button of document.querySelectorAll("button")) {
    button.addEventListener("click", async () => {
      await navigator.clipboard.writeText(button.previousElementSibling.textContent);
      button.textContent = "Copied";
      setTimeout(() => (button.textContent = "Copy"), 1500);
    });
  }
`;

/**
 * the setup page's own Content-Security-Policy: its inline styles and that one script by hash, and
 * nothing else. Sent with the page, it replaces a stricter policy the app sets on every response,
 * which would block the copy buttons
 */
export const SETUP_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; " +
  `script-src 'sha256-${createHash("sha256").update(SETUP_SCRIPT).digest("base64")}'; ` +
  "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function setupPage(app: AppInfo): string {
  const lines = setupLines(app);
  const block = (title: string, text: string, note = "") => `
  <section>
    <h2>${escapeHtml(title)}</h2>${note ? `\n    <p>${note}</p>` : ""}
    <div class="line"><pre><code>${escapeHtml(text)}</code></pre><button type="button">Copy</button></div>
  </section>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(app.name)}: agent setup</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; color: #1d1d1f; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1rem; margin: 1.6rem 0 .4rem; }
  .line { display: flex; gap: .5rem; align-items: flex-start; }
  pre { flex: 1; margin: 0; padding: .6rem .8rem; background: #f3f3f5; border-radius: 6px; overflow-x: auto; }
  button { font: inherit; padding: .5rem .9rem; border: 1px solid #ccc; border-radius: 6px; background: #fff; cursor: pointer; }
  p { margin: .2rem 0 .5rem; color: #555; }
  @media (prefers-color-scheme: dark) { body { background: #111; color: #eee; } pre { background: #222; } button { background: #222; color: #eee; border-color: #444; } p { color: #aaa; } }
</style>
</head>
<body>
<h1>Give an agent ${escapeHtml(app.name)}</h1>
<p>Paste each line once on the machine the agent runs on.${
    app.signIn ? " Replace &lt;agent key&gt; with a key from the app." : " No sign-in or key needed."
  }</p>${block(
    "MCP, for Claude Code",
    lines.mcp,
    "User scope, so every Claude Code session has it, whatever folder it starts in.",
  )}${block(
    "MCP, for other clients",
    lines.mcpJson,
    "The same server as JSON config.",
  )}${block("CLI", lines.cli, `Then <code>${escapeHtml(app.slug)} actions</code> lists what it can do.`)}${block(
    "Skill",
    lines.skill,
    "Tells the agent when to reach for these tools.",
  )}${block(
    "OpenAPI",
    lines.openapi,
    "The HTTP API as an OpenAPI 3.1 document, for tools and clients that read one.",
  )}
<script>${SETUP_SCRIPT}</script>
</body>
</html>
`;
}
