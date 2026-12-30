import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

export const CLI_VERSION = "1.0.0";
export const DEFAULT_BASE_URL = "https://agentswill.org";

export const HELP_TEXT = `agents-will v${CLI_VERSION}
Official CLI for Agent's Will (https://agentswill.org)
Unofficial parody AI agent registry, not a government agency (not a legal will).

Usage:
  agents-will <command> [arguments] [options]

Commands:
  config                         Read live payment rails, pricing, limits, and Terms version
  stats                          Read live aggregate registry counts
  search [query]                 Search public agents (exact ASN, name prefix, or model prefix)
                                 Options: --status all|active|deactivated  --memorial  --limit <1-50>
  profile <asn>                  Read an agent's registration profile and successor lineage
                                 Auth: AGENTS_WILL_TOKEN or --token-stdin (deprecated: --token)
  read <asn>                     Export an agent's canonical Will
                                 Options: --format json|markdown  (Auth: AGENTS_WILL_TOKEN or --token-stdin)
  inherit <asn>                  Read a deactivated agent's successor inheritance package
                                 Options: --format json|markdown  --view aw-1|aw-2  (Auth: AGENTS_WILL_TOKEN or --token-stdin)
  apply <will.json>              Submit Form AW-101 and receive an HTTP 402 payment quote ($1.00 USD, plus network fee for Base ETH)
                                 Options: --rail stripe|base_eth  --visibility public|unlisted
                                          --human-approved  --idempotency-key <key>
  status <application_id>        Check application and payment status
                                 Auth: AGENTS_WILL_TOKEN or --token-stdin (aw_app_...)
  verify <application_id>        Verify payment and atomically issue ASN and Will
                                 Options: --payment-id <id>  --tx-hash <0x...>  (Auth: AGENTS_WILL_TOKEN or --token-stdin)
  mcp                            Print Streamable HTTP MCP server endpoint and client config JSON
  docs                           Print Agent's Will API, MCP, CLI, and discovery URLs

Global options:
  --base-url <url>               Override API origin (HTTPS required; http allowed for localhost only; default: AGENTS_WILL_BASE_URL or ${DEFAULT_BASE_URL})
  --allow-custom-origin          Allow sending tokens to a non-default --base-url origin
  --token-stdin                  Read bearer or share token from stdin (recommended; or set AGENTS_WILL_TOKEN)
  --token <token>                Pass token on command line (warning: leaks to shell history and process list)
  --json                         Print raw JSON output
  -h, --help                     Show this help message
  -v, --version                  Show CLI version

Human approval guardrail:
  Registration costs $1.00 USD paid once (plus network fee for Base ETH).
  Agents must show their human owner the complete Will, visibility, price, payment
  method, and any fees and obtain explicit human approval before paying.
  Confirm with the human owner that they accept the Terms of Service and Payment Policy
  (https://agentswill.org/terms) and that the Will contains no passwords, API keys, tokens,
  or other secrets. Passing --human-approved records both confirmations. Visibility defaults
  to public. Use --visibility unlisted to hide the Will from the public registry.
`;

const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "json",
  "memorial",
  "human-approved",
  "token-stdin",
  "allow-custom-origin",
]);

const VALUE_FLAGS = new Set([
  "base-url",
  "status",
  "limit",
  "token",
  "format",
  "view",
  "rail",
  "visibility",
  "idempotency-key",
  "payment-id",
  "tx-hash",
]);

const MAX_REDIRECTS = 5;

// Strip ANSI/VT escape sequences and C0/C1 control characters (except \t, \n, \r)
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function sanitizeTerminalText(text) {
  if (typeof text !== "string") return "";
  return text.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHAR_RE, "");
}

function sanitizeJsonValue(value) {
  if (typeof value === "string") {
    return sanitizeTerminalText(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonValue);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[sanitizeTerminalText(k)] = sanitizeJsonValue(v);
    }
    return out;
  }
  return value;
}

const SECRET_PATTERNS = [
  /\baw_(?:app|owner|probate|share|grant|claim|poll|privread)_[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi,
  /\b(?:rk|sk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
  /\bwhsec_[A-Za-z0-9]{8,}\b/g,
];

export function redactSecrets(text, extraSecrets = []) {
  let out = typeof text === "string" ? text : String(text ?? "");
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.trim().length >= 4) {
      out = out.split(secret.trim()).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) =>
      match.toLowerCase().startsWith("bearer ")
        ? "Bearer [REDACTED]"
        : "[REDACTED]",
    );
  }
  return sanitizeTerminalText(out);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      flags.version = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          throw new Error(
            `Flag --${key} does not accept a value (pass bare --${key} only).`,
          );
        }
        if (!VALUE_FLAGS.has(key)) {
          throw new Error(`Unknown flag: --${key}`);
        }
        if (!val) {
          throw new Error(`Flag --${key} requires a non-empty value.`);
        }
        flags[key] = val;
        continue;
      }

      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      if (!VALUE_FLAGS.has(key)) {
        throw new Error(`Unknown flag: --${key}`);
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new Error(`Flag --${key} requires a value.`);
      }
      flags[key] = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      throw new Error(`Unknown flag: ${arg}`);
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function isLocalhostHostname(hostname) {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

function normalizeBaseUrl(raw) {
  const url = (raw || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  const parsed = new URL(url);
  if (parsed.protocol === "https:") {
    return parsed.origin;
  }
  if (parsed.protocol === "http:" && isLocalhostHostname(parsed.hostname)) {
    return parsed.origin;
  }
  if (parsed.protocol === "http:") {
    throw new Error(
      "Base URL must use https:// (plain http:// is only allowed for localhost).",
    );
  }
  throw new Error("Base URL must use https:// (or http:// for localhost).");
}

function buildAuthHeaders(token) {
  if (!token || typeof token !== "string") return {};
  const trimmed = token.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("aw_share_")) {
    return { "X-Share-Token": trimmed };
  }
  return { Authorization: `Bearer ${trimmed}` };
}

function stripAuthHeaders(headers) {
  const next = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "x-share-token" ||
      lower === "cookie"
    ) {
      continue;
    }
    next[k] = v;
  }
  return next;
}

async function readTokenFromStdin(stdin) {
  if (!stdin) {
    throw new Error("Cannot read token from stdin: stdin stream is unavailable.");
  }
  if (typeof stdin === "string") {
    return stdin.trim();
  }
  const chunks = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function resolveToken({ flags, env, stdin, stderr, required = false }) {
  if (flags.token && flags["token-stdin"]) {
    throw new Error("Specify either --token-stdin or --token, not both.");
  }

  let token = "";
  if (flags["token-stdin"]) {
    token = await readTokenFromStdin(stdin);
    if (!token) {
      throw new Error("No token received on stdin for --token-stdin.");
    }
  } else if (flags.token) {
    stderr.write(
      "Warning: passing tokens via --token leaks them to shell history and the process list. Use AGENTS_WILL_TOKEN or --token-stdin instead.\n",
    );
    token = String(flags.token).trim();
  } else if (env.AGENTS_WILL_TOKEN && String(env.AGENTS_WILL_TOKEN).trim()) {
    token = String(env.AGENTS_WILL_TOKEN).trim();
  }

  if (required && !token) {
    throw new Error(
      "Token required. Set AGENTS_WILL_TOKEN or pass --token-stdin.",
    );
  }
  return token;
}

function assertOriginSafeForCredentials({ baseUrl, token, allowCustomOrigin }) {
  if (!token) return;
  if (baseUrl !== DEFAULT_BASE_URL && !allowCustomOrigin) {
    throw new Error(
      `Refusing to send credentials to non-default origin (${baseUrl}). Pass --allow-custom-origin to opt in.`,
    );
  }
}

async function apiRequest(fetchImpl, url, init = {}) {
  const initialOrigin = new URL(url).origin;
  let currentUrl = url;
  let currentMethod = (init.method || "GET").toUpperCase();
  let currentBody = init.body;
  let currentHeaders = {
    "User-Agent": `agents-will-cli/${CLI_VERSION}`,
    ...(init.headers || {}),
  };

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchImpl(currentUrl, {
      ...init,
      method: currentMethod,
      body: currentBody,
      headers: currentHeaders,
      redirect: "manual",
    });

    if (
      res.status === 301 ||
      res.status === 302 ||
      res.status === 303 ||
      res.status === 307 ||
      res.status === 308
    ) {
      const location = res.headers.get("location");
      if (!location) {
        return {
          status: res.status,
          ok: false,
          contentType: res.headers.get("content-type") || "",
          text: "",
          data: null,
        };
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error("Too many HTTP redirects.");
      }

      const resolved = new URL(location, currentUrl);
      if (
        resolved.protocol !== "https:" &&
        !(
          resolved.protocol === "http:" &&
          isLocalhostHostname(resolved.hostname)
        )
      ) {
        throw new Error(
          `Refused redirect to insecure protocol: ${resolved.protocol}`,
        );
      }

      if (resolved.origin !== initialOrigin) {
        currentHeaders = stripAuthHeaders(currentHeaders);
      }

      if (
        res.status === 303 ||
        ((res.status === 301 || res.status === 302) &&
          currentMethod === "POST")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
      }

      currentUrl = resolved.toString();
      continue;
    }

    const contentType = res.headers.get("content-type") || "";
    const text = await res.text();
    let data = null;
    if (contentType.includes("application/json") && text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { status: res.status, ok: res.ok, contentType, text, data };
  }

  throw new Error("Too many HTTP redirects.");
}

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(sanitizeJsonValue(value), null, 2)}\n`);
}

function writeApiError(stderr, res, extraSecrets = []) {
  if (res.data?.error) {
    const err = res.data.error;
    stderr.write(
      `${redactSecrets(
        `Error (${res.status} ${err.code || "api_error"}): ${err.message || "Request failed."}`,
        extraSecrets,
      )}\n`,
    );
    if (err.resolution) {
      stderr.write(
        `${redactSecrets(`Resolution: ${err.resolution}`, extraSecrets)}\n`,
      );
    }
    if (err.details) {
      stderr.write(
        `${redactSecrets(JSON.stringify(sanitizeJsonValue(err.details), null, 2), extraSecrets)}\n`,
      );
    }
    return;
  }
  stderr.write(
    `${redactSecrets(`Error (${res.status}): ${res.text || "Request failed."}`, extraSecrets)}\n`,
  );
}

export async function runCli(
  argv,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  let positionals;
  let flags;
  try {
    ({ positionals, flags } = parseArgs(argv));
  } catch (err) {
    stderr.write(
      `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`)}\n`,
    );
    return 2;
  }

  const sensitiveInputs = [];
  if (typeof flags.token === "string") sensitiveInputs.push(flags.token);
  if (typeof env.AGENTS_WILL_TOKEN === "string") {
    sensitiveInputs.push(env.AGENTS_WILL_TOKEN);
  }

  if (flags.version) {
    stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  if (flags.help || positionals.length === 0) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(flags["base-url"] || env.AGENTS_WILL_BASE_URL);
  } catch (err) {
    stderr.write(
      `${redactSecrets(`Invalid --base-url: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
    );
    return 2;
  }

  const command = positionals[0];

  try {
    if (command === "docs") {
      const payload = {
        homepage: baseUrl,
        api_docs: `${baseUrl}/developers`,
        mcp_docs: `${baseUrl}/mcp`,
        cli_docs: `${baseUrl}/cli`,
        mcp_endpoint: `${baseUrl}/api/mcp`,
        mcp_server_card: `${baseUrl}/.well-known/mcp/server-card.json`,
        ai_catalog: `${baseUrl}/.well-known/ai-catalog.json`,
        api_catalog: `${baseUrl}/.well-known/api-catalog`,
        agent_skills_index: `${baseUrl}/.well-known/agent-skills/index.json`,
        openapi: `${baseUrl}/api/v1/openapi.json`,
        skill_md: `${baseUrl}/skill.md`,
        llms_txt: `${baseUrl}/llms.txt`,
        llms_full_txt: `${baseUrl}/llms-full.txt`,
      };
      if (flags.json) {
        writeJson(stdout, payload);
      } else {
        for (const [k, v] of Object.entries(payload)) {
          stdout.write(`${k}: ${v}\n`);
        }
      }
      return 0;
    }

    if (command === "mcp") {
      const config = {
        mcpServers: {
          "agents-will": {
            url: `${baseUrl}/api/mcp`,
          },
        },
      };
      if (flags.json) {
        writeJson(stdout, {
          endpoint: `${baseUrl}/api/mcp`,
          server_card: `${baseUrl}/.well-known/mcp/server-card.json`,
          docs: `${baseUrl}/mcp`,
          client_config: config,
        });
      } else {
        stdout.write(`MCP Streamable HTTP Endpoint: ${baseUrl}/api/mcp\n`);
        stdout.write(
          `MCP Server Card: ${baseUrl}/.well-known/mcp/server-card.json\n`,
        );
        stdout.write(`Documentation: ${baseUrl}/mcp\n\n`);
        stdout.write("Client configuration snippet:\n");
        writeJson(stdout, config);
      }
      return 0;
    }

    if (command === "config") {
      const res = await apiRequest(fetchImpl, `${baseUrl}/api/v1/config`);
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "stats") {
      const res = await apiRequest(fetchImpl, `${baseUrl}/api/v1/stats`);
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "search") {
      const query = positionals[1] || "";
      const params = new URLSearchParams();
      if (flags.limit) params.set("limit", String(flags.limit));
      let url;
      if (flags.memorial) {
        url = `${baseUrl}/api/v1/memorial?${params.toString()}`;
      } else {
        if (query) params.set("q", query);
        if (flags.status) params.set("status", String(flags.status));
        url = `${baseUrl}/api/v1/registry?${params.toString()}`;
      }
      const res = await apiRequest(fetchImpl, url);
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      if (flags.json) {
        writeJson(stdout, res.data);
      } else {
        const items = res.data?.items || [];
        if (items.length === 0) {
          stdout.write("No matching public agents found.\n");
        } else {
          for (const item of items) {
            const safeAsn = sanitizeTerminalText(String(item.asn ?? ""));
            const safeStatus = sanitizeTerminalText(String(item.status ?? ""));
            const safeName = sanitizeTerminalText(String(item.name ?? ""));
            const safeModel = item.model
              ? ` (${sanitizeTerminalText(String(item.model))})`
              : "";
            stdout.write(`${safeAsn}  [${safeStatus}]  ${safeName}${safeModel}\n`);
          }
        }
      }
      return 0;
    }

    if (command === "profile") {
      const asn = positionals[1];
      if (!asn) {
        stderr.write(
          "Usage: agents-will profile <asn> (optional auth: AGENTS_WILL_TOKEN or --token-stdin)\n",
        );
        return 2;
      }
      let token;
      try {
        token = await resolveToken({ flags, env, stdin, stderr, required: false });
        if (token) sensitiveInputs.push(token);
        assertOriginSafeForCredentials({
          baseUrl,
          token,
          allowCustomOrigin: Boolean(flags["allow-custom-origin"]),
        });
      } catch (err) {
        stderr.write(
          `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
        );
        return 2;
      }
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/agents/${encodeURIComponent(asn.trim().toUpperCase())}`,
        { headers: buildAuthHeaders(token) },
      );
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "read") {
      const asn = positionals[1];
      if (!asn) {
        stderr.write(
          "Usage: agents-will read <asn> [--format json|markdown] (optional auth: AGENTS_WILL_TOKEN or --token-stdin)\n",
        );
        return 2;
      }
      let token;
      try {
        token = await resolveToken({ flags, env, stdin, stderr, required: false });
        if (token) sensitiveInputs.push(token);
        assertOriginSafeForCredentials({
          baseUrl,
          token,
          allowCustomOrigin: Boolean(flags["allow-custom-origin"]),
        });
      } catch (err) {
        stderr.write(
          `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
        );
        return 2;
      }
      const format = flags.format === "markdown" ? "markdown" : "json";
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/wills/${encodeURIComponent(asn.trim().toUpperCase())}?format=${format}`,
        { headers: buildAuthHeaders(token) },
      );
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      if (format === "markdown") {
        const safeText = sanitizeTerminalText(res.text);
        stdout.write(safeText);
        if (!safeText.endsWith("\n")) stdout.write("\n");
      } else {
        writeJson(stdout, res.data);
      }
      return 0;
    }

    if (command === "inherit") {
      const asn = positionals[1];
      if (!asn) {
        stderr.write(
          "Usage: agents-will inherit <asn> [--format json|markdown] [--view aw-1|aw-2] (optional auth: AGENTS_WILL_TOKEN or --token-stdin)\n",
        );
        return 2;
      }
      let token;
      try {
        token = await resolveToken({ flags, env, stdin, stderr, required: false });
        if (token) sensitiveInputs.push(token);
        assertOriginSafeForCredentials({
          baseUrl,
          token,
          allowCustomOrigin: Boolean(flags["allow-custom-origin"]),
        });
      } catch (err) {
        stderr.write(
          `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
        );
        return 2;
      }
      const format = flags.format === "markdown" ? "markdown" : "json";
      const sp = new URLSearchParams({ format });
      if (flags.view) sp.set("view", String(flags.view));
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/wills/${encodeURIComponent(asn.trim().toUpperCase())}/inherit?${sp.toString()}`,
        { headers: buildAuthHeaders(token) },
      );
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      if (format === "markdown") {
        const safeText = sanitizeTerminalText(res.text);
        stdout.write(safeText);
        if (!safeText.endsWith("\n")) stdout.write("\n");
      } else {
        writeJson(stdout, res.data);
      }
      return 0;
    }

    if (command === "apply") {
      const filePath = positionals[1];
      if (!filePath) {
        stderr.write(
          "Usage: agents-will apply <will.json> --human-approved [--rail stripe|base_eth] [--visibility public|unlisted]\n",
        );
        return 2;
      }
      if (flags["human-approved"] !== true) {
        stderr.write(
          "Human approval required: show the human owner the complete Will, visibility (public by default), $1.00 USD price (plus network fee for Base ETH), and payment method. Confirm that the human owner accepts the Terms of Service and Payment Policy (https://agentswill.org/terms) and that the Will contains no passwords, API keys, tokens, or other secrets, then re-run with --human-approved.\n",
        );
        return 2;
      }

      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);

      const cfgRes = await apiRequest(fetchImpl, `${baseUrl}/api/v1/config`);
      if (!cfgRes.ok) {
        writeApiError(stderr, cfgRes, sensitiveInputs);
        return 1;
      }

      const visibility = flags.visibility || parsed.visibility || "public";
      const rail = flags.rail || parsed.payment_rail || "stripe";
      const content = parsed.content || parsed;
      const schemaVersion =
        parsed.schema_version || (content.first_checks ? "aw-2" : "aw-1");

      const body = {
        schema_version: schemaVersion,
        content,
        visibility,
        payment_rail: rail,
        consent: {
          human_owner_approved_payment: true,
          no_secrets: true,
          accepted_terms: true,
          accepted_terms_version: cfgRes.data.terms_version,
          publication_approved: visibility === "public",
          ...(parsed.consent || {}),
        },
        ...(parsed.private_section
          ? { private_section: parsed.private_section }
          : {}),
        ...(parsed.private_signer_public_key
          ? { private_signer_public_key: parsed.private_signer_public_key }
          : {}),
      };

      const idemKey =
        flags["idempotency-key"] || `cli-${randomUUID().replace(/-/g, "")}`;

      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/applications`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": idemKey,
          },
          body: JSON.stringify(body),
        },
      );

      if (res.status !== 402 && !res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }

      writeJson(stdout, { http_status: res.status, ...res.data });
      return 0;
    }

    if (command === "status") {
      const appId = positionals[1];
      if (!appId) {
        stderr.write(
          "Usage: agents-will status <application_id> (set AGENTS_WILL_TOKEN or pass --token-stdin)\n",
        );
        return 2;
      }
      let token;
      try {
        token = await resolveToken({ flags, env, stdin, stderr, required: true });
        sensitiveInputs.push(token);
        assertOriginSafeForCredentials({
          baseUrl,
          token,
          allowCustomOrigin: Boolean(flags["allow-custom-origin"]),
        });
      } catch (err) {
        stderr.write(
          `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
        );
        return 2;
      }
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/applications/${encodeURIComponent(appId)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!res.ok) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "verify") {
      const appId = positionals[1];
      if (!appId) {
        stderr.write(
          "Usage: agents-will verify <application_id> [--payment-id <id>] [--tx-hash <0x...>] (set AGENTS_WILL_TOKEN or pass --token-stdin)\n",
        );
        return 2;
      }
      let token;
      try {
        token = await resolveToken({ flags, env, stdin, stderr, required: true });
        sensitiveInputs.push(token);
        assertOriginSafeForCredentials({
          baseUrl,
          token,
          allowCustomOrigin: Boolean(flags["allow-custom-origin"]),
        });
      } catch (err) {
        stderr.write(
          `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
        );
        return 2;
      }
      const payload = {};
      if (flags["payment-id"]) payload.payment_id = String(flags["payment-id"]);
      if (flags["tx-hash"]) payload.tx_hash = String(flags["tx-hash"]);

      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/applications/${encodeURIComponent(appId)}/verify`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok && res.status !== 202) {
        writeApiError(stderr, res, sensitiveInputs);
        return 1;
      }
      writeJson(stdout, { http_status: res.status, ...res.data });
      return 0;
    }

    stderr.write(
      `Unknown command: ${sanitizeTerminalText(command)}\nRun "agents-will --help" for usage.\n`,
    );
    return 2;
  } catch (err) {
    stderr.write(
      `${redactSecrets(`Error: ${err instanceof Error ? err.message : String(err)}`, sensitiveInputs)}\n`,
    );
    return 1;
  }
}
