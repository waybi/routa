"use client";

/**
 * Hover text for a lane step left on "follow default": the model the step
 * really runs (specialist model > global tier setting > code tier table) and
 * where its reasoning effort comes from (global tier setting > acp default).
 *
 * Every step can target a different provider, so this hook loads the tier
 * table for each provider it is asked about and quotes that provider's values.
 */
import { useCallback } from "react";

import { useTranslation } from "@/i18n";
import {
  buildStepDefaultHint,
  toSpecialistLocale,
  useKanbanModelTiersForProviders,
} from "@/client/kanban-model-tiers/use-kanban-model-tiers";

export function useStepDefaultModelHint(
  providerIds: Array<string | null | undefined>,
): (specialistId: string | undefined, providerId: string | undefined) => string | undefined {
  const { t, locale } = useTranslation();
  const dataByProvider = useKanbanModelTiersForProviders(toSpecialistLocale(locale), providerIds);
  const copy = t.kanbanModelTiers;

  return useCallback(
    (specialistId, providerId) => {
      if (!providerId) return undefined;
      return buildStepDefaultHint(copy, dataByProvider[providerId] ?? null, specialistId, providerId);
    },
    [copy, dataByProvider],
  );
}
