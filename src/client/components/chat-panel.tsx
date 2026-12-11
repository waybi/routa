"use client";

/**
 * ChatPanel - Full-screen ACP chat interface
 *
 * Renders streaming `session/update` SSE notifications from an opencode process.
 * Handles all ACP sessionUpdate types.
 */

import {useCallback, useEffect, useMemo, useRef, useState,} from "react";
import {createPortal} from "react-dom";
import {v4 as uuidv4} from "uuid";
import type {UseAcpActions, UseAcpState} from "../hooks/use-acp";
import {type InputContext, TiptapInput} from "./tiptap-input";
import type {SkillSummary} from "../skill-client";
import { shortenRepoPath, type RepoSelection } from "./repo-picker";
import {SessionConfigSelects, SetupView, hasSessionConfigPicker} from "./chat-panel/components";
import {useChatMessages} from "./chat-panel/hooks";
import {useSessionConfigOptions} from "./chat-panel/hooks/use-session-config-options";
import {type ParsedTask,} from "../utils/task-block-parser";
import {type TaskInfo, TaskProgressBar, type FileChangesSummary} from "./task-progress-bar";
import {
  MessageBubble,
  isAskUserQuestionMessage,
  AskUserQuestionBubble,
  hasAskUserQuestionAnswers,
  isPermissionRequestMessage,
  PermissionRequestBubble,
} from "@/client/components/message-bubble";
import {TracePanel} from "@/client/components/trace-panel";
import type {WorkspaceData, CodebaseData} from "../hooks/use-workspaces";
import {getFileChangesSummary} from "../utils/file-changes-tracker";
import { TriangleAlert, X, KeyRound, Copy, Check, Monitor } from "lucide-react";
import { useTranslation } from "@/i18n";
import { toast } from "./toast";


// ─── Message Types ─────────────────────────────────────────────────────

type MessageRole = "user" | "assistant" | "thought" | "tool" | "plan" | "info" | "terminal";

export interface ChatMessage {
  id: string;
  role: MessageRole;
  content: string;
  timestamp: Date;
  toolName?: string;
  toolStatus?: string;
  toolCallId?: string;
  toolKind?: string;
  /** Raw input parameters for tool calls */
  toolRawInput?: Record<string, unknown>;
  /** Raw output payload for tool calls before string formatting */
  toolRawOutput?: unknown;
  /** Task ID for delegated tasks (delegate_task_to_agent) */
  delegatedTaskId?: string;
  /** Completion summary when a delegated task completes */
  completionSummary?: string;
  /** Raw update payload for debug/info display */
  rawData?: Record<string, unknown>;
  planEntries?: PlanEntry[];
  usageUsed?: number;
  usageSize?: number;
  costAmount?: number;
  costCurrency?: string;
  // Terminal fields
  terminalId?: string;
  terminalCommand?: string;
  terminalArgs?: string[];
  terminalInteractive?: boolean;
  terminalExited?: boolean;
  terminalExitCode?: number | null;
}

export interface PlanEntry {
  content: string;
  priority?: "high" | "medium" | "low";
  status?: "pending" | "in_progress" | "completed";
}

const MISSING_PENDING_INTERACTIVE_REQUEST_MESSAGE = "No pending interactive request found for this session";

/**
 * Server messages that all mean the same thing to the user: the agent process
 * behind this session is gone and the message did not land.
 *
 * They are matched by substring because they come from three different code
 * paths (ownership lease, dead ACP process, dead Claude process) with
 * different wording. The raw text names internal instance ids and lease
 * timestamps; the user needs "it's gone, click Resume".
 */
const AGENT_GONE_ERROR_MARKERS = [
  "embedded ACP processes cannot be resumed on a different instance",
  "process is not running",
  "No ACP agent process for session",
  "No Claude Code process for session",
  "process for session",
  "not found in store",
] as const;

export function isAgentGoneError(message: string | null | undefined): boolean {
  if (!message) return false;
  return AGENT_GONE_ERROR_MARKERS.some((marker) => message.includes(marker));
}

interface ChatPanelProps {
  acp: UseAcpState & UseAcpActions;
  activeSessionId: string | null;
  traceSessionId?: string | null;
  onEnsureSession: (cwd?: string, provider?: string, modeId?: string, model?: string, reasoningEffort?: string) => Promise<string | null>;
  onSelectSession: (sessionId: string) => Promise<void>;
  skills?: SkillSummary[];
  repoSkills?: SkillSummary[];
  onLoadSkill?: (name: string) => Promise<string | null>;
  repoSelection: RepoSelection | null;
  onRepoChange: (selection: RepoSelection | null) => void;
  onTasksDetected?: (tasks: ParsedTask[]) => void;
  agentRole?: string;
  onAgentRoleChange?: (role: string) => void;
  onCreateSession?: (provider: string) => void;
  workspaces?: WorkspaceData[];
  activeWorkspaceId?: string | null;
  onWorkspaceChange?: (id: string) => void;
  onWorkspaceCreate?: (title: string) => Promise<void> | void;
  codebases?: CodebaseData[];
  /** When set, pre-fills the chat input (e.g. to restore text after a session error) */
  inputPrefill?: string | null;
  /** Called after inputPrefill has been consumed */
  onInputPrefillConsumed?: () => void;
  /** Optional composer tool action that enables Canvas prompt handling for the next turn. */
  onPrepareCanvasPrompt?: () => void;
  canvasPromptActive?: boolean;
  canvasPromptLabel?: string;
  canvasPromptShortLabel?: string;
  onDecoratePrompt?: (text: string) => string;
  onDecoratedPromptSent?: () => void;
  /** Optional recovery action for a selected historical session. */
  /**
   * `willAutoResend` is true when the panel holds the failed message and will
   * re-send it into the recovered session itself; the parent should then skip
   * seeding a restore prompt into the input.
   */
  onResumeActiveSession?: (options?: { willAutoResend: boolean }) => Promise<void>;
  /**
   * True when the parent knows this session already finished its work (e.g. a
   * kanban lane session marked completed). A dead process is then the normal
   * end state, not a fault: the banner turns grey with no Resume button —
   * unless the user tried to send a message here, which really did fail.
   */
  sessionFinished?: boolean;
  /** Optional: told whenever the working state (prompt in flight / stream running) changes. */
  onRunStateChange?: (running: boolean) => void;
  /**
   * Optional compact header (kanban card detail): the session info row is a
   * single tighter line and the "session finished" note folds into that row
   * (one truncated line, full text on hover) instead of a two-line banner.
   * Real send failures keep the red banner with Resume. Off by default.
   */
  compactSessionHeader?: boolean;
  /**
   * Optional: receives an element at the start of the session info row so
   * the parent can render its own chips into the same line (via a portal).
   * Only used together with `compactSessionHeader`.
   */
  sessionInfoLeadingRef?: (node: HTMLSpanElement | null) => void;
  /**
   * Optional (session detail page): render the compact session info row into
   * this element (via a portal) instead of above the messages, so it can share
   * a line with the parent's tabs. `null` means the target is not mounted yet:
   * nothing renders (no flash of a separate row). Only used together with
   * `compactSessionHeader`; leave undefined to keep the row in place.
   */
  sessionInfoPortalTarget?: HTMLElement | null;
}

// ─── Main Component ────────────────────────────────────────────────────

export function ChatPanel({
  acp,
  activeSessionId,
  traceSessionId,
  onEnsureSession,
  onSelectSession,
  skills = [],
  repoSkills = [],
  agentRole,
  onAgentRoleChange,
  onCreateSession: _onCreateSession,
  onLoadSkill,
  repoSelection,
  onRepoChange,
  onTasksDetected,
  workspaces = [],
  activeWorkspaceId,
  onWorkspaceChange,
  onWorkspaceCreate,
  codebases: _codebases = [],
  inputPrefill,
  onInputPrefillConsumed,
  onPrepareCanvasPrompt,
  canvasPromptActive,
  canvasPromptLabel,
  canvasPromptShortLabel,
  onDecoratePrompt,
  onDecoratedPromptSent,
  onResumeActiveSession,
  sessionFinished = false,
  onRunStateChange,
  compactSessionHeader = false,
  sessionInfoLeadingRef,
  sessionInfoPortalTarget,
}: ChatPanelProps) {
  const { t } = useTranslation();
  const { connected, loading, error, authError, updates, promptSession, clearAuthError } = acp;
  const canvasPromptDisabled = !connected;
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [copiedRepoPath, setCopiedRepoPath] = useState(false);
  // View mode: 'chat' or 'trace'
  const [viewMode, setViewMode] = useState<"chat" | "trace">("chat");
  const [isResumingActiveSession, setIsResumingActiveSession] = useState(false);
  // The prompt whose send failed because the agent process was gone. The
  // input clears on send, so without this the user would have to retype it
  // after clicking Resume.
  const failedPromptRef = useRef<{ sessionId: string; text: string; skillContext?: { skillName: string; skillContent: string } } | null>(null);
  // Which session the user has tried to send to since opening it. A dead agent
  // on a finished session is only a real problem once a message was attempted.
  const [promptAttemptedSessionId, setPromptAttemptedSessionId] = useState<string | null>(null);
  useEffect(() => {
    setPromptAttemptedSessionId(null);
  }, [activeSessionId]);

  // Use the extracted chat messages hook
  const {
    visibleMessages,
    sessions,
    sessionModeById,
    sessionConfigOptionsById,
    isSessionRunning,
    checklistItems,
    fileChangesState,
    usageInfo,
    setMessagesBySession,
    setIsSessionRunning,
    fetchSessions,
    resetStreamingRefs,
  } = useChatMessages({
    activeSessionId,
    updates,
    onTasksDetected,
  });

  // Model / reasoning-effort config of the live session (GET/POST config-options).
  const sessionConfig = useSessionConfigOptions({
    sessionId: activeSessionId,
    notifiedOptions: activeSessionId ? sessionConfigOptionsById?.[activeSessionId] : undefined,
    // Re-read when a turn starts or ends, e.g. after a resume brought the process back.
    refreshKey: isSessionRunning,
  });
  const storedSessionModel = activeSessionId
    ? sessions.find((session) => session.sessionId === activeSessionId)?.model
    : undefined;
  // The toolbar capsule mirrors the live session and is read-only while the
  // agent is gone. Whenever that slot exists it is the only model control; the
  // composer's own capsule (model + effort for the next session) steps aside so
  // the two never disagree.
  // "new" / placeholder ids are route markers, not sessions: a composer on
  // those must keep offering the create-session model · effort capsule.
  const hasLiveSession = Boolean(
    activeSessionId && activeSessionId !== "new" && activeSessionId !== "__placeholder__",
  );
  const sessionReservesModelSlot = hasSessionConfigPicker({
    configOptions: sessionConfig.configOptions,
    unavailable: sessionConfig.unavailable,
    fallbackModel: storedSessionModel,
  });

  // Extract task-type tool calls for TaskProgressBar (existing behavior)
  const delegatedTasks = useMemo<TaskInfo[]>(() => {
    return visibleMessages
      .filter((msg) => msg.role === "tool" && msg.toolKind === "task")
      .map((msg) => {
        const rawInput = msg.toolRawInput ?? {};
        const description = (rawInput.description as string) ?? "";
        const subagentType = (rawInput.subagent_type as string) ?? (rawInput.specialist as string) ?? "";
        // Map toolStatus to TaskInfo status
        let status: TaskInfo["status"] = "pending";
        if (msg.toolStatus === "completed") status = "completed";
        else if (msg.toolStatus === "failed") status = "failed";
        else if (msg.toolStatus === "delegated") status = "delegated";
        else if (msg.toolStatus === "running" || msg.toolStatus === "in_progress") status = "running";

        return {
          id: msg.id,
          title: description || msg.toolName || t.common.tasks,
          description,
          subagentType,
          status,
          completionSummary: msg.completionSummary,
        };
      });
  }, [visibleMessages, t]);

  // Extract plan entries from plan messages
  const planTasks = useMemo<TaskInfo[]>(() => {
    // Find the latest plan message with entries
    const planMessages = visibleMessages.filter(
      (msg) => msg.role === "plan" && msg.planEntries && msg.planEntries.length > 0
    );
    if (planMessages.length === 0) return [];

    // Use the most recent plan
    const latestPlan = planMessages[planMessages.length - 1];
    return (latestPlan.planEntries ?? []).map((entry, index) => ({
      id: `plan-${index}`,
      title: entry.content,
      status: entry.status === "completed" ? "completed"
        : entry.status === "in_progress" ? "running"
        : "pending",
      description: entry.priority ? `Priority: ${entry.priority}` : undefined,
    }));
  }, [visibleMessages]);

  // Combine checklist items into TaskInfo format for display
  const taskInfos = useMemo<TaskInfo[]>(() => {
    // Convert checklist items to TaskInfo
    const checklistTasks: TaskInfo[] = checklistItems.map((item) => ({
      id: item.id,
      title: item.text,
      status: item.status === "in_progress" ? "running" :
              item.status === "cancelled" ? "failed" :
              item.status as TaskInfo["status"],
    }));

    // Priority: checklist items > plan tasks > delegated tasks
    if (checklistTasks.length > 0) return checklistTasks;
    if (planTasks.length > 0) return planTasks;
    return delegatedTasks;
  }, [checklistItems, planTasks, delegatedTasks]);

  // Pending AskUserQuestion messages — shown sticky above input, not in chat stream
  const pendingAskUserQuestions = useMemo(() => {
    return visibleMessages.filter(
      (msg) =>
        msg.role === "tool" &&
        isAskUserQuestionMessage(msg) &&
        !hasAskUserQuestionAnswers(msg) &&
        msg.toolStatus !== "failed",
    );
  }, [visibleMessages]);

  const pendingPermissionRequests = useMemo(() => {
    return visibleMessages.filter(
      (msg) =>
        msg.role === "tool" &&
        isPermissionRequestMessage(msg) &&
        msg.toolStatus !== "failed" &&
        msg.toolStatus !== "completed",
    );
  }, [visibleMessages]);

  // File changes summary for TaskProgressBar
  const fileChangesSummary = useMemo<FileChangesSummary | undefined>(() => {
    const summary = getFileChangesSummary(fileChangesState);
    if (summary.fileCount === 0) return undefined;
    return summary;
  }, [fileChangesState]);

  // Whether the agent is currently processing a turn (prompt in flight or
  // streaming updates still arriving). Drives the working indicator below the
  // message stream so users can tell the agent is busy rather than stuck.
  const isWorking = loading || isSessionRunning;

  useEffect(() => {
    onRunStateChange?.(isWorking);
  }, [isWorking, onRunStateChange]);

  // Auto-scroll
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [visibleMessages, isWorking]);

  // Fetch sessions on mount and when active session changes
  useEffect(() => {
    fetchSessions();
  }, [fetchSessions, activeSessionId]);

  // ── Actions ──────────────────────────────────────────────────────────

  const updateInteractiveRequestMessage = useCallback((
    toolCallId: string,
    status: "completed" | "failed",
    response: Record<string, unknown>,
    errorMessage?: string,
  ) => {
    if (!activeSessionId) return;

    setMessagesBySession((prev) => {
      const msgs = prev[activeSessionId] ?? [];
      return {
        ...prev,
        [activeSessionId]: msgs.map((msg) =>
          msg.toolCallId === toolCallId
            ? {
                ...msg,
                toolStatus: status,
                toolRawInput: {
                  ...((msg.toolRawInput as Record<string, unknown>) ?? {}),
                  ...response,
                },
                toolRawOutput: errorMessage
                  ? { message: errorMessage }
                  : msg.toolRawOutput,
              }
            : msg,
        ),
      };
    });
  }, [activeSessionId, setMessagesBySession]);

  const handleRepoChange = onRepoChange;

  const handleSubmitAskUserQuestion = useCallback(async (
    toolCallId: string,
    response: Record<string, unknown>,
  ) => {
    try {
      await acp.respondToUserInput(toolCallId, response);
      updateInteractiveRequestMessage(toolCallId, "completed", response);
    } catch (error) {
      if (error instanceof Error && error.message.includes(MISSING_PENDING_INTERACTIVE_REQUEST_MESSAGE)) {
        updateInteractiveRequestMessage(toolCallId, "failed", response, MISSING_PENDING_INTERACTIVE_REQUEST_MESSAGE);
        return;
      }
      throw error;
    }
  }, [acp, updateInteractiveRequestMessage]);

  const handleSubmitPermissionRequest = useCallback(async (
    toolCallId: string,
    response: Record<string, unknown>,
  ) => {
    try {
      await acp.respondToUserInput(toolCallId, response);
      updateInteractiveRequestMessage(toolCallId, "completed", response);
    } catch (error) {
      if (error instanceof Error && error.message.includes(MISSING_PENDING_INTERACTIVE_REQUEST_MESSAGE)) {
        updateInteractiveRequestMessage(toolCallId, "failed", response, MISSING_PENDING_INTERACTIVE_REQUEST_MESSAGE);
        return;
      }
      throw error;
    }
  }, [acp, updateInteractiveRequestMessage]);

  const handleTerminalInput = useCallback(async (terminalId: string, data: string) => {
    await acp.writeTerminal(terminalId, data);
  }, [acp]);

  const handleTerminalResize = useCallback(async (terminalId: string, cols: number, rows: number) => {
    await acp.resizeTerminal(terminalId, cols, rows);
  }, [acp]);

  const handleSend = useCallback(async (text: string, context: InputContext) => {
    if (!text.trim()) return;

    // Use cwd from repo selection if set
    const cwd = context.cwd || repoSelection?.path || undefined;

    // If user selected a provider via @mention, switch to it
    if (context.provider) {
      acp.setProvider(context.provider);
    }

    if (context.sessionId && context.sessionId !== activeSessionId) {
      await onSelectSession(context.sessionId);
    }

    // Ensure we have a session — pass cwd, provider, model and reasoning effort
    const sid = context.sessionId ?? activeSessionId
      ?? (await onEnsureSession(cwd, context.provider, context.mode, context.model, context.reasoningEffort));
    if (!sid) return;
    if (acp.sessionId !== sid) {
      await onSelectSession(sid);
    }
    if (context.mode) {
      await acp.setMode(context.mode);
    }

    // Reset streaming refs before sending
    resetStreamingRefs(sid);

    // Build the final prompt:
    // - If a skill is selected, load its content and pass as structured context
    //   to the backend so it can inject via appendSystemPrompt (SDK) or
    //   prepend to prompt (CLI) for proper skill integration.
    let finalPrompt = text;
    let skillContext: { skillName: string; skillContent: string } | undefined;
    if (context.skill && onLoadSkill) {
      const skillContent = await onLoadSkill(context.skill);
      if (skillContent) {
        skillContext = { skillName: context.skill, skillContent };
        // Also prepend as fallback for providers that don't support appendSystemPrompt
        finalPrompt = `[Skill: ${context.skill}]\n${skillContent}\n\n---\n\n${text}`;
      }
    }

    // Show the user message
    setMessagesBySession((prev) => {
      const next = { ...prev };
      const arr = next[sid] ? [...next[sid]] : [];
      const displayParts: string[] = [];
      // @ is now for files
      if (context.files && context.files.length > 0) {
        for (const file of context.files) {
          displayParts.push(`@${file.label}`);
        }
      }
      // # is now for agents/sessions
      if (context.sessionId) displayParts.push(`#session-${context.sessionId.slice(0, 8)}`);
      if (context.provider) displayParts.push(`#${context.provider}`);
      if (context.mode) displayParts.push(`[${context.mode}]`);
      if (context.skill) displayParts.push(`/${context.skill}`);
      const prefix = displayParts.length ? displayParts.join(" ") + " " : "";
      arr.push({ id: uuidv4(), role: "user", content: prefix + text, timestamp: new Date() });
      next[sid] = arr;
      return next;
    });

    const decoratedPrompt = onDecoratePrompt ? onDecoratePrompt(finalPrompt) : finalPrompt;

    // Remember what we are about to send. promptSession does not throw — it
    // reports failure through acp.error — so the effect below decides whether
    // this becomes the retry payload.
    failedPromptRef.current = { sessionId: sid, text: decoratedPrompt, skillContext };
    setPromptAttemptedSessionId(sid);
    await promptSession(sid, decoratedPrompt, skillContext);
    if (onDecoratePrompt) onDecoratedPromptSent?.();

    // Reset streaming refs after sending
    resetStreamingRefs(sid);

    // Task extraction is now handled by the useEffect that watches messagesBySession
  }, [
    activeSessionId,
    onEnsureSession,
    onSelectSession,
    promptSession,
    repoSelection,
    onLoadSkill,
    acp,
    resetStreamingRefs,
    setMessagesBySession,
    onDecoratePrompt,
    onDecoratedPromptSent,
  ]);

  // ── Setup State ──────────────────────────────────────────────────────

  const [setupInput, setSetupInput] = useState("");

  const handleStartSession = useCallback(async (value: { model: string; reasoningEffort: string }) => {
    if (!setupInput.trim()) return;
    await handleSend(setupInput, {
      model: value.model || undefined,
      reasoningEffort: value.reasoningEffort || undefined,
    });
    setSetupInput("");
  }, [setupInput, handleSend]);

  // Set when Resume is clicked while a failed prompt is held. The resend
  // happens in the effect below once activeSessionId points at the new
  // session, because onResumeActiveSession does not return the id — the
  // parent swaps it via state.
  const [pendingResendAfterResume, setPendingResendAfterResume] = useState<{
    fromSessionId: string;
    text: string;
    skillContext?: { skillName: string; skillContent: string };
  } | null>(null);

  const handleResumeActiveSession = useCallback(async () => {
    if (!onResumeActiveSession || isResumingActiveSession) return;
    setIsResumingActiveSession(true);
    const failed = failedPromptRef.current;
    const willAutoResend = Boolean(failed && isAgentGoneError(error) && failed.sessionId === activeSessionId);
    if (willAutoResend && failed) {
      setPendingResendAfterResume({
        fromSessionId: failed.sessionId,
        text: failed.text,
        skillContext: failed.skillContext,
      });
    }
    try {
      await onResumeActiveSession({ willAutoResend });
    } catch (resumeError) {
      // The parent already routed this into acp.error, so the banner shows
      // it. Rethrowing from a void click handler only produces an unhandled
      // rejection.
      setPendingResendAfterResume(null);
      console.error("[chat-panel] Resume failed:", resumeError);
    } finally {
      setIsResumingActiveSession(false);
    }
  }, [activeSessionId, error, isResumingActiveSession, onResumeActiveSession]);

  // A held prompt is only meaningful while the "agent gone" banner is up.
  // Drop it when a *different* error replaces that banner. Do not drop it on
  // error → null: Resume clears acp.error as part of recovering, and the
  // resend below still needs the payload at that point.
  useEffect(() => {
    if (error && !isAgentGoneError(error)) {
      failedPromptRef.current = null;
    }
  }, [error]);

  useEffect(() => {
    if (!pendingResendAfterResume || !activeSessionId) return;
    // Still on the dead session: the parent has not swapped yet.
    if (activeSessionId === pendingResendAfterResume.fromSessionId) return;
    // Resume failed and left an error behind — do not fire into it.
    if (error) {
      setPendingResendAfterResume(null);
      return;
    }

    const { text, skillContext } = pendingResendAfterResume;
    setPendingResendAfterResume(null);
    failedPromptRef.current = null;
    resetStreamingRefs(activeSessionId);
    // Toast at dispatch, not completion: the reply can take tens of seconds,
    // and the point of the toast is to confirm the user's words went out.
    toast.success(t.sessions.resentAfterResume);
    void promptSession(activeSessionId, text, skillContext);
  }, [activeSessionId, error, pendingResendAfterResume, promptSession, resetStreamingRefs, t]);

  // The user-facing text for the error banner. Ownership/lease and
  // dead-process errors are rewritten; everything else passes through.
  const errorBanner = useMemo(() => {
    if (!error) return null;
    if (isAgentGoneError(error)) {
      if (sessionFinished && promptAttemptedSessionId !== activeSessionId) {
        return {
          tone: "ended" as const,
          title: t.sessions.agentFinished,
          hint: t.sessions.agentFinishedHint,
          raw: error,
        };
      }
      return {
        tone: "error" as const,
        title: t.sessions.agentGone,
        hint: onResumeActiveSession && activeSessionId ? t.sessions.agentGoneHint : null,
        raw: error,
      };
    }
    return { tone: "error" as const, title: error, hint: null, raw: error };
  }, [activeSessionId, error, onResumeActiveSession, promptAttemptedSessionId, sessionFinished, t]);

  // ── Render ───────────────────────────────────────────────────────────

  const portalSessionInfo = compactSessionHeader && sessionInfoPortalTarget !== undefined;
  const compactSessionInfoRow = activeSessionId && compactSessionHeader ? (
    <div
      className={portalSessionInfo
        ? "flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap"
        : "flex min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap border-b border-default px-2 py-1"}
      data-testid="chat-session-info-row"
    >
      <span ref={sessionInfoLeadingRef} className="inline-flex shrink-0 items-center empty:hidden" data-testid="chat-session-info-leading" />
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-secondary" title={activeSessionId}>
        {t.sessions.sessionInfo} {activeSessionId}
      </span>
      {errorBanner?.tone === "ended" && (
        <span
          className="min-w-0 max-w-[14rem] shrink truncate text-[11px] text-secondary"
          role="status"
          data-testid="chat-ended-inline"
          title={`${errorBanner.title} ${errorBanner.hint ?? ""}`.trim()}
        >
          {errorBanner.title}
        </span>
      )}
      <a
        href={`/traces?sessionId=${encodeURIComponent(traceSessionId ?? activeSessionId)}${activeWorkspaceId ? `&workspaceId=${encodeURIComponent(activeWorkspaceId)}` : ""}`}
        target="_blank"
        rel="noreferrer"
        className="shrink-0 rounded-md border border-default px-2 py-0.5 text-[11px] font-medium text-secondary transition-colors hover:bg-hover"
      >
        Debug
      </a>
      <div className="flex shrink-0 items-center rounded-md bg-subtle p-0.5">
        <button
          onClick={() => setViewMode("chat")}
          className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
            viewMode === "chat" ? "bg-surface text-primary shadow-sm" : "text-secondary hover:text-primary"
          }`}
        >
          {t.chat.viewToggle.chat}
        </button>
        <button
          onClick={() => setViewMode("trace")}
          className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
            viewMode === "trace" ? "bg-surface text-primary shadow-sm" : "text-secondary hover:text-primary"
          }`}
        >
          {t.chat.viewToggle.trace}
        </button>
      </div>
    </div>
  ) : null;

  return (
    <div className="flex flex-col h-full bg-surface">
      {/* Session info bar with view toggle */}
      {portalSessionInfo
        ? (compactSessionInfoRow && sessionInfoPortalTarget ? createPortal(compactSessionInfoRow, sessionInfoPortalTarget) : null)
        : compactSessionInfoRow}
      {activeSessionId && !compactSessionHeader && (
        <div className="px-5 py-2 border-b border-default flex items-center justify-between">
          <div className="flex min-w-0 items-center gap-2">
            <span className="w-1.5 h-1.5 rounded-full bg-success" />
            <span
              className="max-w-[36rem] overflow-x-auto whitespace-nowrap text-[11px] text-secondary font-mono"
              title={activeSessionId}
            >
              {t.sessions.sessionInfo} {activeSessionId}
            </span>
          </div>
          {/* View toggle: Chat | Trace */}
          <div className="flex items-center gap-2">
            <a
              href={`/traces?sessionId=${encodeURIComponent(traceSessionId ?? activeSessionId)}${activeWorkspaceId ? `&workspaceId=${encodeURIComponent(activeWorkspaceId)}` : ""}`}
              target="_blank"
              rel="noreferrer"
              className="rounded-md border border-default px-3 py-1 text-[11px] font-medium text-secondary transition-colors hover:bg-hover"
            >
              Debug
            </a>
            <div className="flex items-center bg-subtle rounded-md p-0.5">
            <button
              onClick={() => setViewMode("chat")}
              className={`px-3 py-1 text-[11px] font-medium rounded-md transition-colors ${
                viewMode === "chat"
                  ? "bg-surface text-primary shadow-sm"
                  : "text-secondary hover:text-primary"
              }`}
            >
              {t.chat.viewToggle.chat}
            </button>
            <button
              onClick={() => setViewMode("trace")}
              className={`px-3 py-1 text-[11px] font-medium rounded-md transition-colors ${
                viewMode === "trace"
                  ? "bg-surface text-primary shadow-sm"
                  : "text-secondary hover:text-primary"
              }`}
            >
              {t.chat.viewToggle.trace}
            </button>
            </div>
          </div>
        </div>
      )}

      {errorBanner?.tone === "ended" && !(compactSessionHeader && activeSessionId) && (
        <div
          className="border-b border-default bg-subtle px-5 py-2 text-xs text-secondary"
          role="status"
          data-testid="chat-ended-banner"
          title={errorBanner.raw}
        >
          <div className="font-medium text-secondary">{errorBanner.title}</div>
          <div className="mt-0.5">{errorBanner.hint}</div>
        </div>
      )}

      {errorBanner && errorBanner.tone === "error" && (
        <div
          className="flex items-start justify-between gap-3 border-b border-danger bg-danger-subtle px-5 py-2 text-xs text-danger"
          role="alert"
          data-testid="chat-error-banner"
          title={errorBanner.raw !== errorBanner.title ? errorBanner.raw : undefined}
        >
          <div className="min-w-0 flex-1">
            <div className="font-medium">{errorBanner.title}</div>
            {errorBanner.hint && (
              <div className="mt-0.5 text-danger">{errorBanner.hint}</div>
            )}
          </div>
          {activeSessionId && onResumeActiveSession && (
            <button
              type="button"
              onClick={() => void handleResumeActiveSession()}
              disabled={isResumingActiveSession || loading}
              className="shrink-0 rounded-md border border-danger bg-surface px-2.5 py-1 text-[11px] font-semibold text-danger transition-colors hover:border-danger hover:bg-danger-subtle disabled:cursor-not-allowed disabled:opacity-60"
              title={t.sessions.resumeHint}
            >
              {isResumingActiveSession ? t.sessions.resuming : t.sessions.resume}
            </button>
          )}
        </div>
      )}

      {/* Authentication Required Banner */}
      {authError && (
        <div className="px-5 py-3 bg-attention-subtle border-b border-attention">
          <div className="flex items-start gap-3">
            <div className="shrink-0 mt-0.5">
              <TriangleAlert className="w-5 h-5 text-attention" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}/>
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-medium text-attention">
                  {t.chat.authRequiredTitle}
                  {authError.agentInfo && (
                    <span className="ml-2 text-xs font-normal text-attention">
                      ({authError.agentInfo.name} v{authError.agentInfo.version})
                    </span>
                  )}
                </h4>
                <button
                  onClick={clearAuthError}
                  className="shrink-0 p-1 rounded hover:bg-attention-subtle transition-colors"
                  title={t.common.dismiss}
                >
                  <X className="w-4 h-4 text-attention" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}/>
                </button>
              </div>
              <p className="mt-1 text-xs text-attention">
                {authError.message}
              </p>
              {authError.authMethods.length > 0 && (
                <div className="mt-3 space-y-2">
                  <p className="text-xs font-medium text-attention">
                    {t.chat.availableAuthMethods}
                  </p>
                  <div className="space-y-1.5">
                    {authError.authMethods.map((method) => (
                      <div
                        key={method.id}
                        className="flex items-start gap-2 p-2 rounded-md bg-attention-subtle"
                      >
                        <KeyRound className="w-4 h-4 mt-0.5 text-attention shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}/>
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-attention">
                            {method.name}
                          </div>
                          <div className="text-xs text-attention mt-0.5">
                            {method.description}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area - Chat or Trace */}
      {viewMode === "trace" ? (
        <TracePanel sessionId={traceSessionId ?? activeSessionId} />
      ) : (visibleMessages.length === 0 && !activeSessionId) ? (

        /* ── Setup / Empty State ── */
        <SetupView
          setupInput={setupInput}
          onSetupInputChange={setSetupInput}
          onStartSession={handleStartSession}
          connected={connected}
          providers={acp.providers}
          selectedProvider={acp.selectedProvider}
          onProviderChange={acp.setProvider}
          workspaces={workspaces}
          activeWorkspaceId={activeWorkspaceId ?? null}
          onWorkspaceChange={(id) => onWorkspaceChange?.(id)}
          onWorkspaceCreate={onWorkspaceCreate}
          repoSelection={repoSelection}
          onRepoChange={onRepoChange}
          agentRole={agentRole}
          onAgentRoleChange={onAgentRoleChange}
        />

      ) : (

        /* ── Active Chat State ── */
        <>
          {/* Messages */}
          <div className="flex-1 overflow-y-auto min-h-0" data-testid="chat-panel-message-shell">
            <div className="max-w-3xl mx-auto px-5 py-5 space-y-2">
              {visibleMessages.length === 0 && activeSessionId && (
                <div className="text-center py-20 text-sm text-secondary">
                  {t.sessions.placeholder}
                </div>
              )}
              {visibleMessages
                .filter((msg) => {
                  // Hide plan messages that have entries (they show in TaskProgressBar)
                  if (msg.role === "plan" && msg.planEntries && msg.planEntries.length > 0) {
                    return false;
                  }
                  // Hide task-type tool messages (delegated tasks) - they show in the right panel CraftersView
                  if (msg.role === "tool" && msg.toolKind === "task") {
                    return false;
                  }
                  // Hide non-interactive provider stderr/process output from the main chat stream.
                  if (msg.role === "terminal" && msg.terminalInteractive === false) {
                    return false;
                  }
                  // Hide pending AskUserQuestion from chat stream — shown sticky above input
                  if (
                    msg.role === "tool"
                    && isAskUserQuestionMessage(msg)
                    && !hasAskUserQuestionAnswers(msg)
                    && msg.toolStatus !== "failed"
                    && msg.toolStatus !== "completed"
                  ) {
                    return false;
                  }
                  if (
                    msg.role === "tool"
                    && isPermissionRequestMessage(msg)
                    && msg.toolStatus !== "failed"
                    && msg.toolStatus !== "completed"
                  ) {
                    return false;
                  }
                  return true;
                })
                .map((msg, index) => (
                  <MessageBubble
                    key={`${msg.id}-${index}`}
                    message={msg}
                    onSubmitAskUserQuestion={handleSubmitAskUserQuestion}
                    onSubmitPermissionRequest={handleSubmitPermissionRequest}
                    onTerminalInput={activeSessionId ? handleTerminalInput : undefined}
                    onTerminalResize={activeSessionId ? handleTerminalResize : undefined}
                  />
                ))}
              {isWorking && (
                <div
                  className="flex items-center gap-2 px-1 py-2"
                  data-testid="chat-working-indicator"
                  role="status"
                  aria-live="polite"
                >
                  <span className="flex items-center gap-1" aria-hidden="true">
                    <span className="h-1.5 w-1.5 rounded-full bg-accent animate-bounce motion-reduce:animate-none [animation-delay:-0.3s]" />
                    <span className="h-1.5 w-1.5 rounded-full bg-accent animate-bounce motion-reduce:animate-none [animation-delay:-0.15s]" />
                    <span className="h-1.5 w-1.5 rounded-full bg-accent animate-bounce motion-reduce:animate-none" />
                  </span>
                  <span className="text-xs text-secondary">
                    {t.chat.working}
                  </span>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>
          </div>

          {/* Input */}
          <div className="border-t border-default bg-surface">
            <div className="max-w-3xl mx-auto px-5 py-3 space-y-2">
              {/* Interactive request sticky cards — displayed above input until user submits */}
              {(pendingAskUserQuestions.length > 0 || pendingPermissionRequests.length > 0) && (
                <div className="space-y-2">
                  {pendingAskUserQuestions
                    .filter((msg) => msg.toolStatus !== "completed")
                    .map((msg) => (
                    <AskUserQuestionBubble
                      key={msg.id}
                      message={msg}
                      onSubmit={handleSubmitAskUserQuestion}
                    />
                  ))}
                  {pendingPermissionRequests
                    .filter((msg) => msg.toolStatus !== "completed")
                    .map((msg) => (
                    <PermissionRequestBubble
                      key={msg.id}
                      message={msg}
                      onSubmit={handleSubmitPermissionRequest}
                    />
                  ))}
                </div>
              )}
              {/* Task Progress Bar - shows above input when tasks or file changes exist */}
              {(taskInfos.length > 0 || fileChangesSummary) && (
                <TaskProgressBar tasks={taskInfos} fileChanges={fileChangesSummary} />
              )}
              <div className="flex min-w-0 gap-2 items-end">
                {onPrepareCanvasPrompt && canvasPromptLabel && canvasPromptShortLabel && (
                  <button
                    type="button"
                    onClick={canvasPromptDisabled ? undefined : onPrepareCanvasPrompt}
                    disabled={canvasPromptDisabled}
                    className={`mb-[1px] flex h-10 shrink-0 items-center gap-2 rounded-xl border px-3 text-xs font-medium transition-colors ${
                      canvasPromptActive
                        ? "border-accent bg-accent-subtle text-accent"
                        : "border-default bg-subtle text-secondary hover:border-accent hover:bg-accent-subtle hover:text-accent"
                    } disabled:cursor-not-allowed disabled:opacity-45`}
                    title={canvasPromptDisabled ? t.chat.connectFirst : canvasPromptLabel}
                    aria-label={canvasPromptLabel}
                    aria-pressed={canvasPromptActive}
                  >
                    <Monitor className="h-4 w-4" aria-hidden="true" />
                    <span>{canvasPromptShortLabel}</span>
                  </button>
                )}
                <TiptapInput
                  onSend={handleSend}
                  onStop={() => {
                    setIsSessionRunning(false);
                    acp.cancel();
                  }}
                  placeholder={
                    connected
                      ? activeSessionId
                        ? t.chat.typeMessage
                        : t.chat.typeCreateSession
                      : t.chat.connectFirst
                  }
                  disabled={!connected}
                  loading={loading || isSessionRunning}
                  skills={skills}
                  repoSkills={repoSkills}
                  providers={acp.providers}
                  selectedProvider={acp.selectedProvider}
                  onProviderChange={acp.setProvider}
                  sessions={sessions}
                  activeSessionMode={activeSessionId ? sessionModeById[activeSessionId] : undefined}
                  repoSelection={repoSelection}
                  onRepoChange={handleRepoChange}
                  agentRole={agentRole}
                  usageInfo={usageInfo}
                  hideModelPicker={hasLiveSession}
                  beforeProviderSlot={sessionReservesModelSlot ? (
                    <SessionConfigSelects
                      configOptions={sessionConfig.configOptions}
                      unavailable={sessionConfig.unavailable}
                      pending={sessionConfig.pending}
                      fallbackModel={storedSessionModel}
                      onChange={sessionConfig.setOption}
                    />
                  ) : undefined}
                  prefillText={inputPrefill}
                  onPrefillConsumed={onInputPrefillConsumed}
                />
              </div>
              {repoSelection?.path && (
                <div className="flex items-center gap-1.5 px-1 text-[10px] text-secondary">
                  <span className="font-medium text-secondary">
                    {t.sessions.repoPath}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono" title={repoSelection.path}>
                    {shortenRepoPath(repoSelection.path)}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(repoSelection.path).then(() => {
                        setCopiedRepoPath(true);
                        window.setTimeout(() => setCopiedRepoPath(false), 1500);
                      }).catch(() => {
                        setCopiedRepoPath(false);
                      });
                    }}
                    className="shrink-0 rounded p-0.5 text-secondary transition-colors hover:bg-hover hover:text-primary"
                    title={t.common.copyToClipboard}
                    aria-label={t.common.copyToClipboard}
                  >
                    {copiedRepoPath ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  </button>
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
