/**
 * Manual live checks against the real gateway. Reads ./secret.env (gitignored):
 *
 *   API=https://api.modelverse.cn/v1
 *   KEY1=...   # broad grants (277 ids as of 2026-09-24)
 *   KEY2=...   # granted promo key (7 ids)
 *
 * Run:  node live/check.ts              # listings + picker/catalog views
 *       node live/check.ts --no-smoke   # same, without the paid chat round-trips
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildModelverseProvider, probeGrants } from "../provider.ts";
import { CATALOG } from "../catalog.ts";
import { createMemoryGrantStore, filterModelsByGrants } from "../grants.ts";
import { fetchModelverseModels } from "../discovery.ts";
import { buildModels } from "../models.ts";

interface SecretEnv {
  API?: string;
  [key: string]: string | undefined;
}

function readSecretEnv(): SecretEnv {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "secret.env"), join(here, "..", "secret.env")];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) throw new Error(`secret.env not found at ${candidates.join(" or ")}`);
  const out: SecretEnv = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) out[match[1]] = match[2];
  }
  return out;
}

async function responsesRoundtrip(api: string, key: string, model: string): Promise<string> {
  const body = {
    model,
    input: "Reply with a single word: pong",
    max_output_tokens: 64,
  };
  const response = await fetch(`${api}/responses`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as {
    status?: string;
    output?: { type?: string; content?: { text?: string }[] }[];
    error?: { message?: string };
  };
  const msg = payload.output?.find((item) => item.type === "message")?.content?.[0]?.text ?? null;
  return `http=${response.status} status=${JSON.stringify(payload.status ?? null)} content=${JSON.stringify(msg)} err=${JSON.stringify(payload.error?.message ?? null).slice(0, 120)}`;
}

async function chatRoundtrip(api: string, key: string, model: string): Promise<string> {
  const body = {
    model,
    messages: [{ role: "user", content: "Reply with a single word: pong" }],
    max_completion_tokens: 500,
  };
  const response = await fetch(`${api}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
    error?: { message?: string };
  };
  return `http=${response.status} content=${JSON.stringify(payload.choices?.[0]?.message?.content ?? null)} err=${JSON.stringify(payload.error?.message ?? null).slice(0, 120)}`;
}

async function main() {
  const env = readSecretEnv();
  const api = env.API ?? "https://api.modelverse.cn/v1";
  console.log(`gateway: ${api}`);

  for (const name of ["KEY1", "KEY2"]) {
    const key = env[name];
    if (!key) continue;
    const probe = await probeGrants(key, api);
    console.log(`${name}: http=${probe.status} granted=${probe.granted} sample=${probe.sample.join(", ")}`);
  }

  // Picker view: exactly what pi's model selector will show for each key.
  // Discovery records the raw grant set, the filter replays it against the
  // curated catalog — the check that KEY2 no longer lists claude/gpt-6/glm.
  for (const name of ["KEY1", "KEY2"]) {
    const key = env[name];
    if (!key) continue;
    const store = createMemoryGrantStore();
    const overlay = await fetchModelverseModels(
      api,
      {
        credential: { type: "api_key", key },
        allowNetwork: true,
        signal: new AbortController().signal,
        publish: async () => true,
      } as never,
      8_000,
      store,
    );
    const all = [...buildModels(api), ...overlay];
    const visible = filterModelsByGrants(all, key, store);
    console.log(
      `\npicker view (${name}): granted=${store.lookup(key)?.ids.length ?? "unknown"} ` +
        `catalog=${all.length} visible=${visible.length} overlay=${overlay.length}`,
    );
    console.log(`  ${visible.map((model) => model.id).join(", ")}`);
    const hidden = all.filter((model) => !visible.some((v) => v.id === model.id)).map((m) => m.id);
    if (hidden.length) console.log(`  hidden: ${hidden.join(", ")}`);
  }

  // Catalog view: what pi resolves *by id* — `--model provider/id`, the
  // settings default, session restore — and what its availability snapshot
  // falls back to when the shared pass is degraded. Both read `getModels()`,
  // so grants must be enforced there, not only in `filterModels`.
  for (const name of ["KEY1", "KEY2"]) {
    const key = env[name];
    if (!key) continue;
    const store = createMemoryGrantStore();
    const provider = buildModelverseProvider(structuralApis(), api, store);
    const cold = provider.getModels().length;
    await provider.refreshModels!({
      credential: { type: "api_key", key },
      allowNetwork: true,
      signal: new AbortController().signal,
      // Apply the publication synchronously, like pi's ModelsStore does, so the
      // overlay lands in the catalog this check reads.
      publish: async (publication: { update?: () => void }) => {
        publication.update?.();
        return true;
      },
    } as never);
    const ids = provider.getModels().map((model) => model.id);
    console.log(
      `\ncatalog view (${name}): cold=${cold} after refresh=${ids.length} ` +
        `granted=${store.lookup(key)?.ids.length ?? "unknown"}`,
    );
    console.log(`  gpt-6-luna resolvable by id: ${ids.includes("gpt-6-luna")}`);
    console.log(`  claude-opus-5-5 resolvable by id: ${ids.includes("claude-opus-5-5")}`);
  }

  if (process.argv.includes("--no-smoke")) {
    console.log("\nchat smoke skipped (--no-smoke)");
    return;
  }

  // Cheap live smoke on granted chat/responses surfaces. Quota-aware: a key
  // whose spend budget is exhausted answers permission_error for everything,
  // so report and move on instead of hammering the gateway.
  for (const name of ["KEY1", "KEY2"]) {
    const key = env[name];
    if (!key) continue;
    console.log(`\nchat/responses smoke (${name}):`);
    const grants = await probeGrants(key, api);
    if (!grants.ok) {
      console.log(`  stop: key rejected (HTTP ${grants.status})`);
      continue;
    }
    const grantedSet = new Set(grants.ids);
    const targets = CATALOG.filter(
      (entry) =>
        grantedSet.has(entry.id) &&
        (entry.api === "openai-completions" || entry.api === "openai-responses"),
    );
    if (targets.length === 0) {
      console.log("  stop: no granted openai-completions/openai-responses models");
      continue;
    }
    for (const entry of targets) {
      const result =
        entry.api === "openai-responses"
          ? await responsesRoundtrip(api, key, entry.id)
          : await chatRoundtrip(api, key, entry.id);
      console.log(`  ${entry.id.padEnd(20)} [${entry.api}] ${result}`);
      if (/quota exceeded/i.test(result)) {
        console.log(`  ${name}: месячная/дневная квота исчерпана — остальные модели пропущены.`);
        break;
      }
    }
  }
}

/** Structural only: no stream is ever invoked by the listing checks. */
function structuralApis(): never {
  return {
    "openai-completions": {},
    "openai-responses": {},
    "anthropic-messages": {},
  } as never;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
