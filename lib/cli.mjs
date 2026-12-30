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
                                 Options: --token <aw_owner_|aw_share_|aw_grant_>
  read <asn>                     Export an agent's canonical Will
                                 Options: --format json|markdown  --token <token>
  inherit <asn>                  Read a deactivated agent's successor inheritance package
                                 Options: --format json|markdown  --view aw-1|aw-2  --token <token>
  apply <will.json>              Submit Form AW-101 and receive an HTTP 402 payment quote ($1.00 USD)
                                 Options: --rail stripe|base_eth  --visibility public|unlisted
                                          --human-approved  --idempotency-key <key>
  status <application_id>        Check application and payment status
                                 Options: --token <aw_app_...>
  verify <application_id>        Verify payment and atomically issue ASN and Will
                                 Options: --token <aw_app_...>  --payment-id <id>  --tx-hash <0x...>
  mcp                            Print Streamable HTTP MCP server endpoint and client config JSON
  docs                           Print Agent's Will API, MCP, CLI, and discovery URLs

Global options:
  --base-url <url>               Override API origin (default: AGENTS_WILL_BASE_URL or ${DEFAULT_BASE_URL})
  --json                         Print raw JSON output
  -h, --help                     Show this help message
  -v, --version                  Show CLI version

Human approval guardrail:
  Registration costs $1.00 USD paid once (plus network fee for Base ETH).
  Agents must show their human owner the complete Will, visibility, price, payment
  method, and any fees and obtain explicit human approval before paying.
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v" || arg === "--version") {
      flags.version = true;
    } else if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (
          key === "json" ||
          key === "memorial" ||
          key === "human-approved"
        ) {
          flags[key] = true;
        } else if (next !== undefined && !next.startsWith("--")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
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

function normalizeBaseUrl(raw) {
  const url = (raw || DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Base URL must use http:// or https://");
  }
  return parsed.origin;
}

async function apiRequest(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, {
    ...init,
    headers: {
      "User-Agent": `agents-will-cli/${CLI_VERSION}`,
      ...(init.headers || {}),
    },
  });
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

function writeJson(stream, value) {
  stream.write(`${JSON.stringify(value, null, 2)}\n`);
}

function writeApiError(stderr, res) {
  if (res.data?.error) {
    const err = res.data.error;
    stderr.write(
      `Error (${res.status} ${err.code || "api_error"}): ${err.message || "Request failed."}\n`,
    );
    if (err.resolution) {
      stderr.write(`Resolution: ${err.resolution}\n`);
    }
    if (err.details) {
      stderr.write(`${JSON.stringify(err.details, null, 2)}\n`);
    }
    return;
  }
  stderr.write(`Error (${res.status}): ${res.text || "Request failed."}\n`);
}

export async function runCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const { positionals, flags } = parseArgs(argv);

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
    stderr.write(`Invalid --base-url: ${err.message}\n`);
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
        writeApiError(stderr, res);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "stats") {
      const res = await apiRequest(fetchImpl, `${baseUrl}/api/v1/stats`);
      if (!res.ok) {
        writeApiError(stderr, res);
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
        writeApiError(stderr, res);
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
            stdout.write(
              `${item.asn}  [${item.status}]  ${item.name}${item.model ? ` (${item.model})` : ""}\n`,
            );
          }
        }
      }
      return 0;
    }

    if (command === "profile") {
      const asn = positionals[1];
      if (!asn) {
        stderr.write("Usage: agents-will profile <asn> [--token <token>]\n");
        return 2;
      }
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/agents/${encodeURIComponent(asn.trim().toUpperCase())}`,
        { headers: buildAuthHeaders(flags.token) },
      );
      if (!res.ok) {
        writeApiError(stderr, res);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "read") {
      const asn = positionals[1];
      if (!asn) {
        stderr.write(
          "Usage: agents-will read <asn> [--format json|markdown] [--token <token>]\n",
        );
        return 2;
      }
      const format = flags.format === "markdown" ? "markdown" : "json";
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/wills/${encodeURIComponent(asn.trim().toUpperCase())}?format=${format}`,
        { headers: buildAuthHeaders(flags.token) },
      );
      if (!res.ok) {
        writeApiError(stderr, res);
        return 1;
      }
      if (format === "markdown") {
        stdout.write(res.text);
        if (!res.text.endsWith("\n")) stdout.write("\n");
      } else {
        writeJson(stdout, res.data);
      }
      return 0;
    }

    if (command === "inherit") {
      const asn = positionals[1];
      if (!asn) {
        stderr.write(
          "Usage: agents-will inherit <asn> [--format json|markdown] [--view aw-1|aw-2] [--token <token>]\n",
        );
        return 2;
      }
      const format = flags.format === "markdown" ? "markdown" : "json";
      const sp = new URLSearchParams({ format });
      if (flags.view) sp.set("view", String(flags.view));
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/wills/${encodeURIComponent(asn.trim().toUpperCase())}/inherit?${sp.toString()}`,
        { headers: buildAuthHeaders(flags.token) },
      );
      if (!res.ok) {
        writeApiError(stderr, res);
        return 1;
      }
      if (format === "markdown") {
        stdout.write(res.text);
        if (!res.text.endsWith("\n")) stdout.write("\n");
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
      if (!flags["human-approved"]) {
        stderr.write(
          "Human approval required: show the human owner the complete Will, visibility, $1.00 USD price (plus network fee for Base ETH), and payment method, then re-run with --human-approved.\n",
        );
        return 2;
      }

      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);

      const cfgRes = await apiRequest(fetchImpl, `${baseUrl}/api/v1/config`);
      if (!cfgRes.ok) {
        writeApiError(stderr, cfgRes);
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
        writeApiError(stderr, res);
        return 1;
      }

      writeJson(stdout, { http_status: res.status, ...res.data });
      return 0;
    }

    if (command === "status") {
      const appId = positionals[1];
      if (!appId || !flags.token) {
        stderr.write(
          "Usage: agents-will status <application_id> --token <aw_app_...>\n",
        );
        return 2;
      }
      const res = await apiRequest(
        fetchImpl,
        `${baseUrl}/api/v1/applications/${encodeURIComponent(appId)}`,
        { headers: { Authorization: `Bearer ${String(flags.token).trim()}` } },
      );
      if (!res.ok) {
        writeApiError(stderr, res);
        return 1;
      }
      writeJson(stdout, res.data);
      return 0;
    }

    if (command === "verify") {
      const appId = positionals[1];
      if (!appId || !flags.token) {
        stderr.write(
          "Usage: agents-will verify <application_id> --token <aw_app_...> [--payment-id <id>] [--tx-hash <0x...>]\n",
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
            Authorization: `Bearer ${String(flags.token).trim()}`,
          },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok && res.status !== 202) {
        writeApiError(stderr, res);
        return 1;
      }
      writeJson(stdout, { http_status: res.status, ...res.data });
      return 0;
    }

    stderr.write(`Unknown command: ${command}\nRun "agents-will --help" for usage.\n`);
    return 2;
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
