"use client";

/**
 * Client side of GET/PUT /api/kanban/model-tiers: the global per-tier default
 * models and reasoning efforts for lane agents. One request per page load is shared by the
 * settings card and the Kanban settings modal hints; `provider` selects the
 * lane whose table is read. There is deliberately no default provider: the
 * card passes the board executor, so changing the board changes both the
 * values shown and the table saved.
 */
import { useCallback, useEffect, useState } from "react";

import { resolveApiPath } from "@/client/config/backend";
import { desktopAwareFetch } from "@/client/utils/diagnostics";
import type { ModelEffortChoice } from "@/client/model-effort/model-effort-choices";

export const KANBAN_MODEL_TIER_KEYS = ["fast", "balanced", "smart"] as const;
export type KanbanModelTierKey = (typeof KANBAN_MODEL_TIER_KEYS)[number];

/**
 * Model groups enabled for lane agents. "DeepSeek" is the display name of the
 * deepseek-official group in DSH config-options; its deepseek-flash is the
 * official DeepSeek-V4.1-Flash and DSH starts it through DSH_ACP_PROVIDER, so
 * it is a valid lane model and must stay in the dropdown.
 */
// Every provider the agent actually advertises is assignable: the catalog only
// lists models DSH can start. A hardcoded allow-list silently dropped providers
// added later (WorkBuddy, 银河, fcc-local ...), so the lane picker keeps
// everything except groups explicitly excluded here.
export const LANE_MODEL_EXCLUDED_GROUPS: string[] = [];

export interface KanbanModelTierState {
  override: string | null;
  codeDefault: string;
  effective: string;
  /** effective null = no global effort, the acp profile default applies. */
  reasoningEffort: { override: string | null; effective: string | null };
}

export interface KanbanModelTiersData {
  providerId: string;
  tiers: Record<KanbanModelTierKey, KanbanModelTierState>;
  specialists: Array<{ id: string; name: string; tier: KanbanModelTierKey; model?: string }>;
}

// Keyed by specialist locale + provider (names differ by locale, tiers by provider).
const sharedRequests = new Map<string, Promise<KanbanModelTiersData>>();

/** Test hook: forget the cached responses. */
export function resetKanbanModelTiersCache(): void {
  sharedRequests.clear();
}

/** Specialist locale for a UI locale ("zh" -> "zh-CN"). */
export function toSpecialistLocale(locale: string | undefined): string {
  return locale === "zh" ? "zh-CN" : "en";
}

function tiersPath(locale: string, providerId: string): string {
  return resolveApiPath(
    `/kanban/model-tiers?locale=${encodeURIComponent(locale)}&provider=${encodeURIComponent(providerId)}`,
  );
}

async function readJson(response: Response): Promise<KanbanModelTiersData> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error((body as { error?: string }).error ?? `HTTP ${response.status}`);
  }
  return body as KanbanModelTiersData;
}

function loadKanbanModelTiers(locale: string, providerId: string): Promise<KanbanModelTiersData> {
  const key = `${locale}|${providerId}`;
  const cached = sharedRequests.get(key);
  if (cached) return cached;
  const request = desktopAwareFetch(tiersPath(locale, providerId), { cache: "no-store" })
    .then(readJson)
    .catch((error: unknown) => {
      sharedRequests.delete(key);
      throw error;
    });
  sharedRequests.set(key, request);
  return request;
}

async function putKanbanModelTiers(
  body: unknown,
  locale: string,
  providerId: string,
): Promise<KanbanModelTiersData> {
  const data = await desktopAwareFetch(tiersPath(locale, providerId), {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(readJson);
  // Every locale/provider view may have changed: drop them so they refetch.
  sharedRequests.clear();
  sharedRequests.set(`${locale}|${providerId}`, Promise.resolve(data));
  return data;
}

/** Set (string) or clear (null) a tier's model; its reasoning effort is kept. */
export function saveKanbanModelTier(
  tier: KanbanModelTierKey,
  model: string | null,
  locale: string,
  providerId: string,
): Promise<KanbanModelTiersData> {
  return putKanbanModelTiers({ [tier]: model }, locale, providerId);
}

/** Set (string) or clear (null) a tier's reasoning effort; its model is kept. */
export function saveKanbanModelTierEffort(
  tier: KanbanModelTierKey,
  reasoningEffort: string | null,
  locale: string,
  providerId: string,
): Promise<KanbanModelTiersData> {
  return putKanbanModelTiers({ [tier]: { reasoningEffort } }, locale, providerId);
}

export function useKanbanModelTiers(
  locale: string,
  providerId: string | null | undefined,
): {
  data: KanbanModelTiersData | null;
  error: string | null;
  setData: (data: KanbanModelTiersData) => void;
} {
  // State carries the provider it belongs to, so a late response for the
  // previous provider can never render under the new one. Updates happen in
  // the async callbacks only (no synchronous setState inside the effect).
  const [state, setState] = useState<{
    providerId: string | null;
    data: KanbanModelTiersData | null;
    error: string | null;
  }>({ providerId: null, data: null, error: null });

  useEffect(() => {
    if (!providerId) return;
    let active = true;
    loadKanbanModelTiers(locale, providerId).then(
      (next) => {
        if (active) setState({ providerId, data: next, error: null });
      },
      (reason: unknown) => {
        if (!active) return;
        setState({
          providerId,
          data: null,
          error: reason instanceof Error ? reason.message : String(reason),
        });
      },
    );
    return () => {
      active = false;
    };
  }, [locale, providerId]);

  const replace = useCallback((next: KanbanModelTiersData) => {
    setState({ providerId: next.providerId, data: next, error: null });
  }, []);

  const current = providerId && state.providerId === providerId ? state : null;
  return { data: current?.data ?? null, error: current?.error ?? null, setData: replace };
}

/**
 * Tier data for several providers at once, used by the Kanban settings modal:
 * each step may target a different provider, and its "follow default" hint
 * must quote that provider's own tier table.
 */
export function useKanbanModelTiersForProviders(
  locale: string,
  providerIds: Array<string | null | undefined>,
): Record<string, KanbanModelTiersData> {
  const [byProvider, setByProvider] = useState<Record<string, KanbanModelTiersData>>({});
  const providerKey = Array.from(new Set(providerIds.filter((id): id is string => Boolean(id)))).sort().join("\n");

  useEffect(() => {
    const ids = providerKey ? providerKey.split("\n") : [];
    if (ids.length === 0) return;
    let active = true;
    for (const providerId of ids) {
      void loadKanbanModelTiers(locale, providerId).then(
        (next) => {
          if (!active) return;
          setByProvider((current) => (
            current[providerId]?.providerId === next.providerId
              ? current
              : { ...current, [providerId]: next }
          ));
        },
        () => {
          // Missing data simply suppresses the hint for that provider.
        },
      );
    }
    return () => {
      active = false;
    };
  }, [locale, providerKey]);

  return byProvider;
}

/** Lane models: the current provider groups, plus every Routa-owned custom alias. */
export function filterLaneModelChoices(models: ModelEffortChoice[] | undefined): ModelEffortChoice[] {
  return (models ?? []).filter((choice) => (
    choice.source === "custom"
    || (choice.group !== undefined && !LANE_MODEL_EXCLUDED_GROUPS.includes(choice.group))
  ));
}

export type StepDefaultModel =
  | { kind: "specialist"; model: string }
  | { kind: "global" | "code"; model: string; tier: KanbanModelTierKey }
  | { kind: "none" };

/**
 * What a lane step left on "follow default" will run: the specialist's own
 * model, else its tier from the global setting, else the code tier table.
 * Undefined when unknown (data not loaded, or a provider other than DSH).
 */
export function resolveStepDefaultModel(
  data: KanbanModelTiersData | null,
  specialistId: string | undefined,
  providerId: string | undefined,
): StepDefaultModel | undefined {
  if (!data || (providerId && providerId !== data.providerId)) return undefined;
  const specialist = specialistId
    ? data.specialists.find((entry) => entry.id === specialistId.toLowerCase())
    : undefined;
  if (!specialist) return specialistId ? undefined : { kind: "none" };
  if (specialist.model) return { kind: "specialist", model: specialist.model };
  const tier = data.tiers[specialist.tier];
  return tier.override
    ? { kind: "global", model: tier.override, tier: specialist.tier }
    : { kind: "code", model: tier.codeDefault, tier: specialist.tier };
}

export type StepDefaultReasoningEffort =
  | { kind: "global"; effort: string; tier: KanbanModelTierKey }
  | { kind: "acp" };

/**
 * The reasoning effort a lane step left on "follow default" runs with (card
 * and step blank): its specialist tier's global effort, else the acp default.
 * Undefined when unknown (data not loaded, a provider other than DSH, or an
 * unknown specialist).
 */
export function resolveStepDefaultReasoningEffort(
  data: KanbanModelTiersData | null,
  specialistId: string | undefined,
  providerId: string | undefined,
): StepDefaultReasoningEffort | undefined {
  if (!data || (providerId && providerId !== data.providerId)) return undefined;
  const specialist = specialistId
    ? data.specialists.find((entry) => entry.id === specialistId.toLowerCase())
    : undefined;
  if (!specialist) return specialistId ? undefined : { kind: "acp" };
  const effort = data.tiers[specialist.tier].reasoningEffort?.effective;
  return effort ? { kind: "global", effort, tier: specialist.tier } : { kind: "acp" };
}

export interface StepDefaultHintCopy {
  tiers: Record<KanbanModelTierKey, string>;
  followDefaultHint: string;
  followDefaultHintNoTier: string;
  hintSourceSpecialist: string;
  hintSourceGlobal: string;
  hintSourceCode: string;
  hintEffortGlobal: string;
  hintEffortDefault: string;
}

/**
 * Hover text for a lane step on "follow default": where its model and its
 * reasoning effort come from. Undefined when the model source is unknown.
 */
export function buildStepDefaultHint(
  copy: StepDefaultHintCopy,
  data: KanbanModelTiersData | null,
  specialistId: string | undefined,
  providerId: string | undefined,
): string | undefined {
  const resolved = resolveStepDefaultModel(data, specialistId, providerId);
  if (!resolved) return undefined;
  const effort = resolveStepDefaultReasoningEffort(data, specialistId, providerId);
  const effortText = effort?.kind === "global"
    ? copy.hintEffortGlobal.replace("{effort}", effort.effort).replace("{tier}", copy.tiers[effort.tier])
    : copy.hintEffortDefault;
  if (resolved.kind === "none") return `${copy.followDefaultHintNoTier}${effortText}`;
  const source = resolved.kind === "specialist"
    ? copy.hintSourceSpecialist
    : (resolved.kind === "global" ? copy.hintSourceGlobal : copy.hintSourceCode)
      .replace("{tier}", copy.tiers[resolved.tier]);
  return `${copy.followDefaultHint.replace("{model}", resolved.model).replace("{source}", source)}${effortText}`;
}
