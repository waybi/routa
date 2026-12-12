import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KanbanModelTiersCard } from "../kanban-model-tiers-card";
import en from "../../../i18n/locales/en";
import zh from "../../../i18n/locales/zh";
import { resetKanbanModelTiersCache } from "../../kanban-model-tiers/use-kanban-model-tiers";
import { KANBAN_BOARD_CONTEXT_EVENT, KANBAN_BOARD_CONTEXT_STORAGE_KEY } from "../../kanban-model-tiers/kanban-board-provider";
import { resetModelEffortChoicesCache } from "../../model-effort/use-model-effort-choices";

const mv = (provider: string, model: string) => JSON.stringify([provider, model]);
const configOptions = {
  configOptions: [{
    id: "model",
    currentValue: mv("local-7357", "claude-opus-5-5"),
    options: [
      { group: "deepseek-official", name: "DeepSeek", options: [{ value: mv("deepseek-official", "deepseek-flash"), name: "DeepSeek Flash" }] },
      {
        group: "local-7357",
        name: "Local 7357",
        options: [
          { value: mv("local-7357", "claude-opus-5-5"), name: "Claude Opus 5.5" },
          { value: mv("local-7357", "claude-sonnet-5-5"), name: "Claude Sonnet 5.5" },
        ],
      },
    ],
  }, {
    id: "reasoning_effort",
    currentValue: "high",
    options: [
      { value: "", name: "Default" },
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  }],
};

const opencodeConfigOptions = {
  configOptions: [{
    id: "model",
    currentValue: "opencode-go/glm-5.3",
    options: [{
      group: "opencode-go",
      name: "OpenCode Go",
      options: [
        { value: "opencode-go/glm-5.3", name: "GLM-5.3" },
        { value: "opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
      ],
    }],
  }, {
    id: "effort",
    currentValue: "max",
    options: [
      { value: "", name: "Default" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  }],
};

const effort = (value: string | null) => ({ override: value, effective: value });
const tiers = (providerId: string, smart: string | null, smartEffort: string | null = null, fastEffort: string | null = null) => ({
  providerId,
  tiers: {
    fast: { override: null, codeDefault: "claude-opus-5-5", effective: "claude-opus-5-5", reasoningEffort: effort(fastEffort) },
    balanced: { override: null, codeDefault: "claude-opus-5-5", effective: "claude-opus-5-5", reasoningEffort: effort(null) },
    smart: {
      override: smart,
      codeDefault: "claude-opus-5-5",
      effective: smart ?? "claude-opus-5-5",
      reasoningEffort: effort(smartEffort),
    },
  },
  specialists: [
    { id: "kanban-dev-executor", name: "Dev Crafter", tier: "smart" },
    { id: "kanban-review-guard", name: "Review Guard", tier: "smart" },
    { id: "issue-enricher", name: "Issue Enricher", tier: "smart" },
    { id: "kanban-done-reporter", name: "Done Reporter", tier: "balanced" },
  ],
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

describe("KanbanModelTiersCard", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let stored: { smart: string | null; smartEffort: string | null; fastEffort: string | null };

  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(KANBAN_BOARD_CONTEXT_STORAGE_KEY, JSON.stringify({
      workspaceId: "ws-1",
      boardId: "board-1",
      boardName: "Local Board",
      providerId: "dsh",
      updatedAt: Date.now(),
    }));
    stored = { smart: null, smartEffort: null, fastEffort: null };
    resetKanbanModelTiersCache();
    resetModelEffortChoicesCache();
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const provider = new URL(url, "http://localhost").searchParams.get("provider") ?? "dsh";
      if (url.includes("/config-options")) return json(url.includes("/providers/opencode/") ? opencodeConfigOptions : configOptions);
      if (url.includes("/kanban/model-tiers")) {
        if (provider === "opencode") {
          return json(tiers("opencode", "opencode-go/glm-5.3", "max", null));
        }
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const smart = body.smart;
          if (smart && typeof smart === "object") {
            stored.smartEffort = (smart as { reasoningEffort?: string | null }).reasoningEffort ?? null;
          } else if ("smart" in body) {
            stored.smart = (smart as string | null) ?? null;
          }
        }
        return json(tiers("dsh", stored.smart, stored.smartEffort, stored.fastEffort));
      }
      throw new Error(`unexpected ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("offers follow-code-default first, then DeepSeek official and Local 7357 models", async () => {
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-smart-select") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(4));
    expect(select.options[0]).toMatchObject({ value: "" });
    expect(select.options[0].textContent).toContain("claude-opus-5-5");
    expect(Array.from(select.options).map((option) => option.value)).toEqual(["", mv("deepseek-official", "deepseek-flash"), mv("local-7357", "claude-opus-5-5"), mv("local-7357", "claude-sonnet-5-5")]);
  });

  it("explains on hover which Kanban specialists use each tier", async () => {
    render(<KanbanModelTiersCard />);
    await waitFor(() => expect(screen.getByTestId("kanban-model-tier-smart").getAttribute("title")).toContain("Dev Crafter"));
    const smartTitle = screen.getByTestId("kanban-model-tier-smart").getAttribute("title")!;
    expect(smartTitle).toContain("Review Guard");
    expect(smartTitle).not.toContain("Issue Enricher");
    expect(smartTitle).toContain("1");
    expect(screen.getByTestId("kanban-model-tier-balanced").getAttribute("title")).toContain("Done Reporter");
    expect(screen.getByTestId("kanban-model-tier-fast").getAttribute("title")).toMatch(/No specialist|没有岗位/);
  });

  it("saves a tier on the server and back to follow-code-default", async () => {
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-smart-select") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(4));

    fireEvent.change(select, { target: { value: mv("local-7357", "claude-sonnet-5-5") } });
    await waitFor(() => expect(screen.getByTestId("kanban-model-tier-smart").textContent).toContain("claude-sonnet-5-5"));
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(JSON.parse(String((put![1] as RequestInit).body))).toEqual({ smart: mv("local-7357", "claude-sonnet-5-5") });
    expect(select.value).toBe(mv("local-7357", "claude-sonnet-5-5"));

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(select.value).toBe(""));
    const puts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(JSON.parse(String((puts.at(-1)![1] as RequestInit).body))).toEqual({ smart: null });
  });

  it("renders a reasoning effort dropdown per tier with follow-default first", async () => {
    render(<KanbanModelTiersCard />);
    for (const tier of ["fast", "balanced", "smart"]) {
      const select = await screen.findByTestId(`kanban-model-tier-${tier}-effort-select`) as HTMLSelectElement;
      await waitFor(() => expect(select.options.length).toBe(4));
      expect(Array.from(select.options).map((option) => option.value)).toEqual(["", "low", "medium", "high"]);
      expect(select.value).toBe("");
      // The model dropdown and its effective line stay visible next to it.
      expect(screen.getByTestId(`kanban-model-tier-${tier}-select`)).toBeTruthy();
      expect(screen.getByTestId(`kanban-model-tier-${tier}-effort-effective`).textContent).toMatch(/follow default|跟随默认/i);
    }
  });

  it("saves only the reasoning effort and clears it with follow-default", async () => {
    stored.smart = "claude-sonnet-5-5";
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-smart-effort-select") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(4));

    fireEvent.change(select, { target: { value: "high" } });
    await waitFor(() => expect(select.value).toBe("high"));
    let puts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(JSON.parse(String((puts.at(-1)![1] as RequestInit).body))).toEqual({ smart: { reasoningEffort: "high" } });
    const effective = screen.getByTestId("kanban-model-tier-smart-effort-effective").textContent;
    expect(effective).toContain("high");
    expect(effective).toMatch(/from this setting|来自这里/);
    // The model is untouched.
    expect((screen.getByTestId("kanban-model-tier-smart-select") as HTMLSelectElement).value).toBe("claude-sonnet-5-5");

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(select.value).toBe(""));
    puts = fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");
    expect(JSON.parse(String((puts.at(-1)![1] as RequestInit).body))).toEqual({ smart: { reasoningEffort: null } });
  });

  it("keeps a stored reasoning effort visible when the agent no longer lists it", async () => {
    stored.fastEffort = "xhigh";
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-fast-effort-select") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe("xhigh"));
    expect(Array.from(select.options).map((option) => option.value)).toContain("xhigh");
    expect(screen.getByTestId("kanban-model-tier-fast-effort-effective").textContent).toContain("xhigh");
  });

  it("renders the resolution order as six steps with decorative separators", async () => {
    render(<KanbanModelTiersCard />);
    const order = await screen.findByTestId("kanban-model-tiers-order");
    const steps = Array.from(order.querySelectorAll("li")).map((item) => item.textContent);
    expect(steps).toEqual(en.kanbanModelTiers.orderSteps);
    expect(en.kanbanModelTiers.orderSteps).toHaveLength(6);
    expect(zh.kanbanModelTiers.orderSteps).toHaveLength(6);
    const separators = order.querySelectorAll("svg");
    expect(separators).toHaveLength(5);
    separators.forEach((separator) => expect(separator.getAttribute("aria-hidden")).toBe("true"));
  });

  it("labels both dropdowns of a tier and stacks them full width", async () => {
    render(<KanbanModelTiersCard />);
    const fast = await screen.findByTestId("kanban-model-tier-fast");
    const model = within(fast).getByLabelText(/^Model/);
    const effortSelect = within(fast).getByLabelText(/^Reasoning effort/);
    expect(model).toBe(within(fast).getByTestId("kanban-model-tier-fast-select"));
    expect(effortSelect).toBe(within(fast).getByTestId("kanban-model-tier-fast-effort-select"));
    expect(model.getAttribute("aria-label")).toBeNull();
    expect(model.className).toContain("w-full");
    expect(effortSelect.className).toContain("w-full");
    expect(effortSelect.className).not.toContain("w-28");
    expect(effortSelect.className).not.toContain("font-mono");
  });

  it("marks an overridden tier and switches its source badges", async () => {
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-smart-select") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(4));
    const tier = screen.getByTestId("kanban-model-tier-smart");
    const copy = en.kanbanModelTiers;
    expect(tier.getAttribute("data-overridden")).toBe("false");
    expect(screen.getByTestId("kanban-model-tier-smart-source").textContent).toBe(copy.sourceCode);

    fireEvent.change(select, { target: { value: mv("local-7357", "claude-sonnet-5-5") } });
    await waitFor(() => expect(tier.getAttribute("data-overridden")).toBe("true"));
    expect(screen.getByTestId("kanban-model-tier-smart-source").textContent).toBe(copy.sourceGlobal);

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(tier.getAttribute("data-overridden")).toBe("false"));
    expect(screen.getByTestId("kanban-model-tier-smart-source").textContent).toBe(copy.sourceCode);

    const effortSelect = screen.getByTestId("kanban-model-tier-smart-effort-select") as HTMLSelectElement;
    await waitFor(() => expect(effortSelect.options.length).toBe(4));
    expect(screen.getByTestId("kanban-model-tier-smart-effort-source").textContent).toBe(copy.effortSourceDefault);
    fireEvent.change(effortSelect, { target: { value: "low" } });
    await waitFor(() => expect(tier.getAttribute("data-overridden")).toBe("true"));
    expect(screen.getByTestId("kanban-model-tier-smart-effort-source").textContent).toBe(copy.effortSourceGlobal);
  });

  it("keeps the save status slot mounted and uses the danger color on failure", async () => {
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-smart-select") as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(4));
    for (const tier of ["fast", "balanced", "smart"]) {
      expect(screen.getByTestId(`kanban-model-tier-${tier}-status`).textContent).toBe("");
    }
    fetchMock.mockImplementationOnce(async () => new Response("boom", { status: 500 }));
    fireEvent.change(select, { target: { value: mv("local-7357", "claude-sonnet-5-5") } });
    const status = screen.getByTestId("kanban-model-tier-smart-status");
    await waitFor(() => expect(status.className).toContain("text-danger"));
    expect(status.className).not.toContain("text-red-600");
    expect(status.textContent).not.toBe("");
  });

  it("drops the accent alert frame and only splits tiers into columns at xl", async () => {
    render(<KanbanModelTiersCard />);
    const card = await screen.findByTestId("kanban-model-tiers-card");
    expect(card.className).not.toMatch(/border-l-4|border-l-desktop-accent|border-desktop-accent\/40/);
    expect(card.className).toContain("border-desktop-border");
    const grid = screen.getByTestId("kanban-model-tiers-grid");
    expect(grid.className).not.toContain("md:grid-cols-3");
    expect(grid.className).toContain("xl:grid-cols-3");
  });

  it("follows the board executor and writes only that executor's table", async () => {
    render(<KanbanModelTiersCard />);
    const select = await screen.findByTestId("kanban-model-tier-smart-select") as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(""));

    window.localStorage.setItem(KANBAN_BOARD_CONTEXT_STORAGE_KEY, JSON.stringify({
      workspaceId: "ws-1",
      boardId: "board-2",
      boardName: "OpenCode Board",
      providerId: "opencode",
      updatedAt: Date.now(),
    }));
    act(() => window.dispatchEvent(new CustomEvent(KANBAN_BOARD_CONTEXT_EVENT)));

    const card = screen.getByTestId("kanban-model-tiers-card");
    await waitFor(() => expect(card.getAttribute("data-provider")).toBe("opencode"));
    await waitFor(() => expect(card.getAttribute("data-provider-source")).toBe("board"));
    await waitFor(() => expect(select.value).toBe("opencode-go/glm-5.3"));
    expect(screen.getByTestId("kanban-model-tiers-board").textContent).toContain("OpenCode Board");

    fireEvent.change(select, { target: { value: "opencode-go/deepseek-v4.1-flash" } });
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(true));
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT")!;
    expect(String(put[0])).toContain("provider=opencode");
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ smart: "opencode-go/deepseek-v4.1-flash" });
  });
});
