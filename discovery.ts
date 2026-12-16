/**
 * Live model discovery — the dynamic half of a semi-dynamic catalog.
 *
 * `GET /v1/models` on Modelverse answers with a per-credential view: a key
 * with broad grants sees 277 ids, a "granted" promo key sees 7 (probed
 * 2026-09-24 with two real keys). That is a feature for us: the overlay
 * reflects what THIS key can actually use — `fetchModels` re-runs per refresh,
 * pi persists the result through its ModelsStore.
 *
 * The overlay is additive and unknowns-only: known catalog ids keep their
 * curated prices/caps; a live listing must not
 * freeze stale CNY rates into the ModelsStore, and a failed listing must not
 * unregister models.
 *
 * The Modelverse listing embeds full CNY pricing per id, so an unknown id
 * WITH a usable single-band price enters the overlay with
 * real prices instead of zero cost (tiered/promo pricing is skipped — see
 * `extractCnyPrice`).
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import type { CnyPrice } from "./catalog.ts";
import { CATALOG_BY_ID } from "./catalog.ts";
import { type ModelverseModel, type OverlaySpec, unknownIdToModel, cnyPerUsd } from "./models.ts";
import { fetchSquareCatalog, type SquareSpec } from "./square.ts";
import type { GrantStore } from "./grants.ts";

/** Payload of `GET /v1/models`. */
interface ModelsResponse {
  object?: string;
  data?: unknown[];
}

export interface GatewayModelListing {
  id?: unknown;
  owned_by?: unknown;
  pricing?: unknown;
  context_length?: unknown;
  top_provider?: {
    context_length?: unknown;
    max_completion_tokens?: unknown;
  };
  architecture?: {
    input_modalities?: unknown;
  };
}

/**
 * Non-chat modalities on this gateway, verified against the 277-id listing
 * (audit 2026-09-24; the surviving chat-usable count is the README's, 140 =
 * 139 models + the `auto` router): embeddings/rerank, audio/
 * realtime/transcribe, TTS, music (suno/midjourney), image/video generation
 * (wan, kling, vidu, happyhorse, pixverse, seedream/seedance, flux,
 * grok-imagine, gpt-image, qwen-image), web-search tools (exa/doubao),
 * translation (qwen-mt), docs (easydoc), batch variants, digital-twin (LingDT).
 * Chat members of these families (codex, grok, laya, MiniMax) are NOT matched.
 */
const EXCLUDED =
  /(embed|embedding|rerank|bge-|bge$|^BAAI\b|whisper|tts|(^|[-_/])asr($|[-_/])|-audio|audio-|realtime|transcribe|translate|-mt-|qwen-mt|music|suno|midjourney|grok-imagine|gpt-image|qwen-image|seedream|seedance|kling|vidu|wan2|wan3|happyhorse|pixverse|flux-|easydoc|cicada|exa-web|web-search|speech-|-live$|live-|-batch$|lingdt|lip-sync|sound-v2|-image$|IndexTTS|text-to-sound |music-v1)/i;

/**
 * Exact ids that must never auto-register even if they slip past the regex.
 *
 * `auto` is deliberately NOT here: the gateway documents it as the Auto Router
 * (`model: "auto"` picks from a candidate pool and reports the actual model in
 * the response `model` field, api_doc/text_api/auto-router.md). A key whose pool
 * is empty answers "no available model for auto" (model_error) — a grant
 * problem, not a routing one.
 */
export const SKIP_MODEL_IDS = new Set<string>([
  // "a decisions model and cannot be used with the chat/completions endpoint;
  //  use the /api/alpha/decisions endpoint" — not a chat model.
  "jev-1.13.0",
  // Listed with KEY1 but both surfaces 404 (probed 2026-09-24).
  "MiniMax-H3-Max",
  "minimax-h3-context-ir",
]);

/** Pull chat-usable ids out of a `/v1/models` body. Pure, network-free. */
export function parseModelIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) return [];
  const data = (payload as ModelsResponse).data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string" || !id.trim()) continue;
    const trimmed = id.trim();
    if (SKIP_MODEL_IDS.has(trimmed)) continue;
    if (EXCLUDED.test(trimmed)) continue;
    ids.push(trimmed);
  }
  return [...new Set(ids)];
}

type ChargeRow = { ChargeItem?: unknown; Price?: unknown };

/**
 * CNY price extraction for an unknown id, from the listing's embedded pricing.
 *
 * Only single-band "default" pricing is trusted: one Condition block, flat
 * rates. Tiered (gpt-5.6/6 272K bands), time-of-day (deepseek peak/off-peak,
 * gpt-5.6-sol), service_tier=Priority and promo/discount pricing are skipped —
 * mismapping those into pi's `ModelCost` would invent numbers; zero cost
 * reads as $0.00 instead.
 */
export function extractCnyPrice(entry: GatewayModelListing | undefined): CnyPrice | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const pricing = (entry as { pricing?: unknown }).pricing;
  if (!Array.isArray(pricing) || pricing.length !== 1) return undefined;
  const block = pricing[0] as { Rates?: unknown };
  if (!Array.isArray(block?.Rates)) return undefined;
  const table = new Map<string, number>();
  for (const rate of block.Rates as ChargeRow[]) {
    if (typeof rate !== "object" || rate === null) continue;
    if (typeof rate.ChargeItem !== "string" || typeof rate.Price !== "number") continue;
    table.set(rate.ChargeItem, rate.Price);
  }
  if (!table.has("input") || !table.has("output_text_tokens")) return undefined;
  const cacheRead = table.get("cache_read_tokens") ?? table.get("cache");
  if (typeof cacheRead !== "number") return undefined;
  const price: CnyPrice = {
    input: table.get("input") as number,
    output: table.get("output_text_tokens") as number,
    cacheRead,
  };
  const cacheWrite =
    table.get("cache_write_5m_tokens") ?? table.get("cache_write_tokens") ?? table.get("cache_write_1h_tokens");
  if (typeof cacheWrite === "number" && cacheWrite > 0) price.cacheWrite = cacheWrite;
  return price;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

/**
 * Extract OpenRouter-style capability metadata published in `GET /v1/models`
 * (`context_length`, `top_provider.max_completion_tokens`,
 * `architecture.input_modalities`) so unknown models not covered by UCloud
 * Square still get real windows and modalities.
 */
export function extractListingSpec(entry: GatewayModelListing | undefined): OverlaySpec | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const contextWindow =
    asPositiveInt(entry.top_provider?.context_length) ?? asPositiveInt(entry.context_length);
  const maxTokens = asPositiveInt(entry.top_provider?.max_completion_tokens);
  const rawModalities = entry.architecture?.input_modalities;
  let input: ("text" | "image")[] | undefined;
  if (Array.isArray(rawModalities)) {
    const filtered = rawModalities.filter(
      (modality): modality is "text" | "image" => modality === "text" || modality === "image",
    );
    if (filtered.length > 0) {
      input = filtered.includes("text") ? [...new Set(filtered)] : ["text", ...new Set(filtered)];
    }
  }
  if (!contextWindow && !maxTokens && !input) return undefined;
  const spec: OverlaySpec = {};
  if (contextWindow) spec.contextWindow = contextWindow;
  if (maxTokens) spec.maxTokens = maxTokens;
  if (input) spec.input = input;
  return spec;
}

function mergeOverlaySpec(square: SquareSpec | undefined, listing: OverlaySpec | undefined): OverlaySpec | undefined {
  if (!square && !listing) return undefined;
  const merged: OverlaySpec = {};
  const contextWindow = square?.contextWindow ?? listing?.contextWindow;
  const maxTokens = square?.maxTokens ?? listing?.maxTokens;
  if (contextWindow) merged.contextWindow = contextWindow;
  if (maxTokens) merged.maxTokens = maxTokens;
  if (listing?.input) merged.input = listing.input;
  return merged;
}

/**
 * Overlay for discovered ids: only ids the curated catalog does not know.
 * Known ids are *not* re-emitted — a plugin update to curated prices/caps
 * wins without waiting for the next refresh.
 */
export function buildOverlay(
  entries: readonly GatewayModelListing[],
  baseUrl: string,
  rate: number,
  known: ReadonlySet<string> = new Set(CATALOG_BY_ID.keys()),
  specs?: ReadonlyMap<string, SquareSpec>,
): ModelverseModel[] {
  const payload: ModelsResponse = { data: entries.slice() };
  const ids = parseModelIds(payload);
  const byId = new Map<string, GatewayModelListing>();
  for (const entry of entries) {
    if (entry && typeof entry.id === "string") byId.set(entry.id, entry);
  }
  return ids
    .filter((id) => !known.has(id) && !SKIP_MODEL_IDS.has(id))
    .map((id) => {
      const listing = byId.get(id);
      return unknownIdToModel(
        id,
        extractCnyPrice(listing),
        baseUrl,
        rate,
        mergeOverlaySpec(specs?.get(id), extractListingSpec(listing)),
      );
    });
}

/**
 * The gateway this refresh should talk to.
 *
 * pi 1.2.0 put the registered provider's effective base URL into
 * `RefreshModelsContext.baseUrl`, overrides included — a `models.json`
 * `providers.modelverse.baseUrl` mirror is composed onto the provider pi-ai
 * refreshes, so the context knows it while the URL captured at registration
 * does not. Requests and the curated catalog already follow that override (pi
 * rewrites each model's `baseUrl` when it composes), so discovery has to as
 * well: without this a mirror setup lists models from the public gateway and
 * stamps every overlay entry with a URL the key was not issued for. Older hosts
 * leave `baseUrl` undefined and get the registration-time value.
 */
export function resolveRefreshBaseUrl(context: RefreshModelsContext, fallback: string): string {
  const configured = context.baseUrl?.trim().replace(/\/+$/, "");
  return configured ? configured : fallback;
}

/** Resolve the bearer token pi's auth layer did not hand us (env-only setups). */
function resolveKey(context: RefreshModelsContext): string | undefined {
  const stored = context.credential;
  if (stored?.type === "api_key" && typeof stored.key === "string" && stored.key.trim()) {
    return stored.key.trim();
  }
  const fromEnv = typeof process !== "undefined" ? process.env?.MODELVERSE_API_KEY : undefined;
  return fromEnv?.trim() ? fromEnv.trim() : undefined;
}

/**
 * `fetchModels` implementation. Never throws: `[]` leaves the curated baseline
 * (and the previously persisted overlay) untouched.
 */
export async function fetchModelverseModels(
  baseUrl: string,
  context: RefreshModelsContext,
  timeoutMs = 8_000,
  grants?: GrantStore,
): Promise<ModelverseModel[]> {
  if (!context.allowNetwork || context.signal.aborted) return [];
  const key = resolveKey(context);
  if (!key) return [];
  const gateway = resolveRefreshBaseUrl(context, baseUrl);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const url = `${gateway.replace(/\/+$/, "")}/models`;
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const listing = await response.json();
    const entries: GatewayModelListing[] =
      typeof listing === "object" && listing !== null && Array.isArray((listing as ModelsResponse).data)
        ? ((listing as ModelsResponse).data as GatewayModelListing[])
        : [];
    // Record the RAW id set for this key (before chat filtering): that is the
    // gateway's own statement of what this key may use, and it is what
    // `filterModels` replays against the curated catalog. Recording only on a
    // successful listing preserves the previous view across outages.
    grants?.record(
      key,
      entries.flatMap((entry) =>
        typeof entry?.id === "string" && entry.id.trim() ? [entry.id.trim()] : [],
      ),
    );
    // Enrich with the gateway's own model-square specs when reachable (no auth
    // needed): real windows/output caps instead of family guesses. Failure is
    // silent — the overlay then falls back to guesses, i.e. prior behaviour.
    const specs = await fetchSquareCatalog(8_000, context.signal);
    return buildOverlay(entries, gateway, cnyPerUsd(), undefined, specs);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
}
