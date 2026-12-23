import { memo, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type UIEvent as ReactUIEvent } from "react";
import type {
  ApprovalView,
  CompanyResearchReport,
  ConversationSummary,
  IntegrationView,
  JobScope,
  MessageAction,
  MessageCard,
  MessageView,
  MissionView,
  PitchDraft,
  ReportView,
  TalentIntakeView,
} from "../../shared/domain";
import { api, errorMessage } from "../api";
import { formatWhen, startVaultioOAuth } from "../oauth";
import { remainingPaceMs, replyPaceMs, waitMs } from "../replyPace";
import type { SessionInfo } from "../types";
import { XeeraFace } from "./XeeraFace";
import {
  ActionsRow,
  ApprovalCardView,
  ConnectCardView,
  IntakeProgressCardView,
  JobsCardView,
  MissionProgressCardView,
  MissionStatusCardView,
  NoticeCardView,
  PitchCardView,
  ReportPanelView,
  ResearchCardView,
  ResearchQuestionsCardView,
  RichText,
  ScheduleCardView,
  Spinner,
  VerificationReportCardView,
  type CardActions,
} from "./cards";

interface MissionDetail {
  mission: MissionView;
  report: ReportView | null;
  approvals?: ApprovalView[];
}

type Panel =
  | { id: string; kind: "mission"; mission: MissionView }
  | { id: string; kind: "report"; mission: MissionView; report: ReportView | null; approvals: ApprovalView[] }
  | { id: string; kind: "approvals"; approvals: ApprovalView[] }
  | { id: string; kind: "pitch"; pitch: PitchDraft }
  | { id: string; kind: "research"; report: CompanyResearchReport };

const WORKING_FALLBACKS = ["Thinking it through", "Working on it", "On it"];

/** One-line plain preview for the conversation list: strip markdown syntax. */
function plainPreview(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*(?:[#>]+|[-*•])\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Contextual status text while Xeera is actually doing something. */
function workingLabelFor(text: string): string | null {
  if (/\bvaultio\s+jobs?\b|\bcheck\s+vaultio\b/i.test(text)) return "Scanning your Vaultio jobs";
  if (/\b(across the (?:net|web|next)|across all|all (?:the )?(?:job )?boards?|job boards?|scan across)\b/i.test(text)) return "Scanning all job boards and the web";
  if (/\b(find|source|scan|search|look for|show|get|more|refresh)\b[^.!?]{0,30}\b(jobs?|roles?|openings?|positions?|vacanc(?:y|ies)|matches)\b|\bjob matches\b/i.test(text)) return "Finding roles that fit";
  if (/\b(research|company report|deep dive|investigate|look into|background check)\b/i.test(text)) return "Researching the company";
  if (/\b(draft|write|create|prepare|make|update|redo)\b[^.!?]{0,30}\b(pitch|cover letter|application|intro|email)\b|\bpitch draft\b/i.test(text)) return "Drafting your pitch";
  if (/\b(refresh|update|regenerate|recheck|check|show|view|read)\b[^.!?]{0,40}\b(report|evidence|verification|verified skills?)\b|\bmy (verified |verification )?report\b/i.test(text)) return "Reading your verified evidence";
  if (/\bscreen(?:ing)?\b/i.test(text)) return "Reviewing the evidence";
  return null;
}

/** Animated "Xeera is working" row shown while a reply is in flight. */
function XeeraWorking({ label }: { label: string | null }) {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (label) return;
    const timer = window.setInterval(() => setTick((value) => (value + 1) % WORKING_FALLBACKS.length), 1800);
    return () => window.clearInterval(timer);
  }, [label]);
  const text = label ?? WORKING_FALLBACKS[tick];
  return (
    <div className="msg msg-assistant working-row" role="status" aria-live="polite">
      <div className="avatar avatar-face" aria-hidden="true"><XeeraFace size={30} mood="thinking" /></div>
      <div className="msg-body">
        <div className="bubble bubble-assistant working-bubble">
          <span className="typing" aria-hidden="true"><span /><span /><span /></span>
          <span className="working-label">
            {text}
            <span className="working-ellipsis" aria-hidden="true"><i>.</i><i>.</i><i>.</i></span>
          </span>
        </div>
      </div>
    </div>
  );
}

/** Reactive CSS media query (mobile layout switches at the same 900px breakpoint as the sidebar). */
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    try { return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false; } catch { return false; }
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const onChange = () => setMatches(mql.matches);
    onChange();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, [query]);
  return matches;
}

const MOBILE_QUERY = "(max-width: 899px)";

function MenuIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
      <path d="M5 9h14" />
      <path d="M5 15h14" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

function DownArrowIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5v14" />
      <path d="m5 12 7 7 7-7" />
    </svg>
  );
}

function ChatDockIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true">
      <path d="M12 3C6.9 3 3 6.5 3 10.9c0 2.2 1 4.2 2.7 5.7-.1 1-.5 2-1.1 2.8-.2.3 0 .7.4.7 1.8-.1 3.4-.7 4.6-1.5 1 .3 2.1.4 3.2.4 5.1 0 9-3.5 9-7.9S17.1 3 12 3z" />
    </svg>
  );
}

function PersonDockIcon() {
  return (
    <svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20c.8-3.4 3.5-5.2 7-5.2s6.2 1.8 7 5.2" />
    </svg>
  );
}

function ComposeDockIcon() {
  return (
    <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
      <path d="M12 8.2v7.6" />
      <path d="M8.2 12h7.6" />
    </svg>
  );
}

const STEP_LABEL: Record<string, string> = {
  intake: "Getting to know you",
  connect: "Connect Vaultio",
  verify: "Verified report",
  jobs: "Finding jobs",
  research: "Company research",
  pitch: "Pitch draft",
  ready: "Ready to send",
};

function renderCard(card: MessageCard, actions: CardActions, key: number) {
  switch (card.type) {
    case "intake_progress":
      return <IntakeProgressCardView key={key} card={card} />;
    case "connect_vaultio":
      return <ConnectCardView key={key} card={card} actions={actions} />;
    case "verification_report":
      return <VerificationReportCardView key={key} card={card} actions={actions} />;
    case "jobs":
      return <JobsCardView key={key} card={card} actions={actions} />;
    case "company_research":
      return <ResearchCardView key={key} card={card} actions={actions} />;
    case "research_questions":
      return <ResearchQuestionsCardView key={key} card={card} actions={actions} />;
    case "pitch":
      return <PitchCardView key={key} pitch={card.pitch} actions={actions} />;
    case "schedule":
      return <ScheduleCardView key={key} card={card} />;
    case "mission":
      return <MissionProgressCardView key={key} card={card} actions={actions} />;
    case "notice":
      return <NoticeCardView key={key} card={card} />;
    case "approvals":
      return (
        <div key={key} className="cards">
          {card.approvals.map((approval) => <ApprovalCardView key={approval.id} approval={approval} actions={actions} />)}
        </div>
      );
    default:
      return null;
  }
}

/**
 * One chat message. Memoized so mission polling (and any parent re-render)
 * doesn't re-render the whole transcript — each row only re-renders when its
 * own message, cards or the busy flag actually change.
 */
const MessageRow = memo(function MessageRow({
  message,
  actions,
  onAction,
  busy,
}: {
  message: MessageView;
  actions: CardActions;
  onAction: (action: MessageAction) => void;
  busy: boolean;
}) {
  const cards = Array.isArray(message.metadata.cards) ? message.metadata.cards : [];
  const messageActions = Array.isArray(message.metadata.actions) ? message.metadata.actions : [];
  const isUser = message.role === "user";
  return (
    <div className={`msg ${isUser ? "msg-user" : "msg-assistant"}`}>
      {!isUser ? <div className="avatar avatar-face" aria-hidden="true"><XeeraFace size={28} mood="idle" animated={false} /></div> : null}
      <div className="msg-body">
        <div className={`bubble ${isUser ? "bubble-user" : "bubble-assistant"}`}>
          {isUser ? <div className="bubble-plain">{message.content}</div> : <RichText text={message.content} />}
        </div>
        <div className="msg-meta"><span className="msg-time">{formatWhen(message.created_at).split(", ").slice(-1)[0]}</span></div>
        {cards.length > 0 ? <div className="cards">{cards.map((card, index) => renderCard(card, actions, index))}</div> : null}
        <ActionsRow actions={messageActions} onAction={onAction} busy={busy} />
      </div>
    </div>
  );
});

export function ChatView({
  session,
  onOpenSettings,
  onToast,
  oauthNotice,
  initialPrompt,
  onInitialPromptHandled,
}: {
  session: SessionInfo;
  onOpenSettings: () => void;
  onToast: (tone: "good" | "bad" | "info", message: string) => void;
  oauthNotice: string | null;
  initialPrompt?: string | null;
  onInitialPromptHandled?: () => void;
}) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [panels, setPanels] = useState<Panel[]>([]);
  const [integration, setIntegration] = useState<IntegrationView | null>(null);
  const [talentView, setTalentView] = useState<TalentIntakeView | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [voiceHint, setVoiceHint] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dictationRef = useRef<any>(null);
  const dictationBaseRef = useRef("");
  const holdStartRef = useRef(0);
  const holdStopRef = useRef(false);
  // Read by the mission-poll loop without re-subscribing it on every keystroke.
  const sendingRef = useRef(false);
  const messagesRef = useRef<MessageView[]>([]);
  const initialPromptSentRef = useRef(false);

  useEffect(() => { messagesRef.current = messages; }, [messages]);

  // Stop any in-progress dictation when leaving the chat view.
  useEffect(() => () => {
    const recognition = dictationRef.current;
    dictationRef.current = null;
    try { recognition?.abort?.(); } catch { /* ignore */ }
  }, []);

  // Close transient mobile popovers when switching conversations.
  useEffect(() => { setDrawerOpen(false); setPlusOpen(false); setShowScrollDown(false); }, [conversationId]);

  const refreshTalent = useCallback(async () => {
    if (session.account_type !== "talent") return;
    try { setTalentView(await api.get<TalentIntakeView>("/api/talent/profile")); } catch { /* ignore */ }
  }, [session.account_type]);

  const loadConversation = useCallback(async (id: string) => {
    const detail = await api.get<{ conversation: ConversationSummary; messages: MessageView[] }>(`/api/conversations/${id}`);
    setMessages(detail.messages);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [convs, integ] = await Promise.all([
          api.get<ConversationSummary[]>("/api/conversations"),
          api.get<IntegrationView | null>("/api/integrations/vaultio"),
        ]);
        if (cancelled) return;
        setIntegration(integ);
        let list = convs;
        if (!list.length) {
          const created = await api.post<ConversationSummary>("/api/conversations", {});
          list = [created];
        }
        if (cancelled) return;
        setConversations(list);
        setConversationId(list[0].id);
        await loadConversation(list[0].id);
        await refreshTalent();
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [loadConversation, refreshTalent]);

  // After returning from Vaultio consent, pick up the new connection state.
  useEffect(() => {
    if (!oauthNotice) return;
    api.get<IntegrationView | null>("/api/integrations/vaultio").then(setIntegration).catch(() => {});
    void refreshTalent();
  }, [oauthNotice, refreshTalent]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, panels.length, sending]);

  // Live mission progress: while any mission is queued/running, poll the
  // conversation and mission detail so the cards update without a dashboard.
  const activeMissionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const message of messages) {
      const cards = Array.isArray(message.metadata.cards) ? message.metadata.cards : [];
      for (const card of cards) {
        if (card.type === "mission" && ["queued", "running", "awaiting_approval"].includes(card.status)) ids.add(card.mission_id);
      }
    }
    for (const panel of panels) {
      if ((panel.kind === "mission" || panel.kind === "report") && ["queued", "running", "awaiting_approval"].includes(panel.mission.status)) {
        ids.add(panel.mission.id);
      }
    }
    return [...ids];
  }, [messages, panels]);

  useEffect(() => {
    if (!conversationId || activeMissionIds.length === 0) return;
    let cancelled = false;
    const tick = async () => {
      // No point polling a background tab — resume on the next visible tick.
      if (document.hidden) return;
      try {
        const [detail, missionDetails] = await Promise.all([
          api.get<{ conversation: ConversationSummary; messages: MessageView[] }>(`/api/conversations/${conversationId}`),
          Promise.all(activeMissionIds.map((id) => api.get<MissionDetail>(`/api/missions/${id}`).catch(() => null))),
        ]);
        if (cancelled) return;
        // Don't clobber an optimistic message while a send is in flight, and
        // don't re-render the transcript when the payload hasn't changed.
        if (!sendingRef.current && JSON.stringify(messagesRef.current) !== JSON.stringify(detail.messages)) {
          setMessages(detail.messages);
        }
        const fresh = missionDetails.filter((item): item is MissionDetail => Boolean(item));
        if (fresh.length) {
          setPanels((prev) => {
            let changed = false;
            const next = [...prev];
            for (const item of fresh) {
              const index = next.findIndex((panel) => (panel.kind === "mission" || panel.kind === "report") && panel.mission.id === item.mission.id);
              if (index >= 0) {
                const panel = next[index] as Extract<Panel, { kind: "mission" | "report" }>;
                const missionSame = JSON.stringify(panel.mission) === JSON.stringify(item.mission);
                if (panel.kind === "report") {
                  const approvals = item.approvals ?? panel.approvals;
                  if (!missionSame
                    || JSON.stringify(panel.report) !== JSON.stringify(item.report)
                    || JSON.stringify(panel.approvals) !== JSON.stringify(approvals)) {
                    next[index] = { ...panel, mission: item.mission, report: item.report, approvals };
                    changed = true;
                  }
                } else if (panel.kind === "mission") {
                  if (!missionSame) {
                    next[index] = { ...panel, mission: item.mission };
                    changed = true;
                  }
                }
              } else {
                next.push({ id: `mission-${item.mission.id}`, kind: "mission", mission: item.mission });
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }
      } catch { /* transient — keep polling */ }
    };
    const timer = window.setInterval(() => void tick(), 2500);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [conversationId, activeMissionIds]);

  async function selectConversation(id: string) {
    if (id === conversationId) return;
    setConversationId(id);
    setPanels([]);
    setError(null);
    try { await loadConversation(id); } catch (err) { setError(errorMessage(err)); }
  }

  async function newChat() {
    try {
      const created = await api.post<ConversationSummary>("/api/conversations", {});
      setConversations((prev) => [created, ...prev]);
      setConversationId(created.id);
      setMessages([]);
      setPanels([]);
      setError(null);
    } catch (err) { onToast("bad", errorMessage(err)); }
  }

  async function clearChat() {
    if (!conversationId || sending || clearing) return;
    if (!window.confirm("Clear all messages in this chat? This can't be undone.")) return;
    setClearing(true);
    setError(null);
    try {
      const detail = await api.delete<{ conversation: ConversationSummary; messages: MessageView[] }>(`/api/conversations/${conversationId}/messages`);
      setMessages(detail.messages);
      setPanels([]);
      setConversations((prev) => [
        detail.conversation,
        ...prev.filter((conversation) => conversation.id !== conversationId),
      ]);
      onToast("good", "Chat cleared.");
    } catch (err) {
      onToast("bad", errorMessage(err));
    } finally {
      setClearing(false);
    }
  }

  async function deleteConversation(id: string) {
    if (deletingId) return;
    const target = conversations.find((conversation) => conversation.id === id);
    const label = target?.title?.trim() || "this conversation";
    if (!window.confirm(`Delete "${label}"? This removes its messages.`)) return;
    setDeletingId(id);
    try {
      await api.delete<{ id: string }>(`/api/conversations/${id}`);
      const remaining = conversations.filter((conversation) => conversation.id !== id);
      if (id !== conversationId) {
        setConversations(remaining);
        onToast("good", "Conversation deleted.");
        return;
      }
      setPanels([]);
      setError(null);
      if (remaining.length) {
        setConversations(remaining);
        setConversationId(remaining[0].id);
        await loadConversation(remaining[0].id);
      } else {
        // Deleting the last chat shouldn't leave an empty dead screen — start fresh.
        const created = await api.post<ConversationSummary>("/api/conversations", {});
        setConversations([created]);
        setConversationId(created.id);
        setMessages([]);
      }
      onToast("good", "Conversation deleted.");
    } catch (err) {
      onToast("bad", errorMessage(err));
    } finally {
      setDeletingId(null);
    }
  }

  const send = useCallback(async (payload: {
    content: string;
    action?: string;
    role_id?: string;
    job_id?: string;
    job_scope?: JobScope;
    research_report_id?: string;
  }): Promise<{ ok: boolean; reply: MessageView | null; error: string | null }> => {
    const content = payload.content.trim();
    if (!content) return { ok: false, reply: null, error: null };
    if (!conversationId || sending) return { ok: false, reply: null, error: "Xeera is still finishing the last reply. Try again in a second." };
    setSending(true);
    setError(null);
    setDraft("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    // Show the user's message immediately — the reply is what's worth waiting
    // for, not an echo of what was just typed.
    const optimistic: MessageView = {
      id: `optimistic-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      conversation_id: conversationId,
      role: "user",
      content,
      metadata: {},
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    sendingRef.current = true;
    const startedAt = Date.now();
    try {
      const result = await api.post<{ conversation: ConversationSummary; messages: MessageView[]; mission: MissionView | null }>(
        `/api/conversations/${conversationId}/messages`,
        {
          content,
          ...(payload.action ? { action: payload.action } : {}),
          ...(payload.role_id ? { role_id: payload.role_id } : {}),
          ...(payload.job_id ? { job_id: payload.job_id } : {}),
          ...(payload.job_scope ? { job_scope: payload.job_scope } : {}),
          ...(payload.research_report_id ? { research_report_id: payload.research_report_id } : {}),
          timezone_offset_minutes: -new Date().getTimezoneOffset(),
          client_message_id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        },
      );
      // Let quick replies land at a human pace instead of popping in at once.
      const reply = result.messages[result.messages.length - 1];
      const hold = remainingPaceMs(replyPaceMs(reply?.role === "assistant" ? reply.content : ""), Date.now() - startedAt);
      if (hold > 0) await waitMs(hold);
      setMessages(result.messages);
      const list = await api.get<ConversationSummary[]>("/api/conversations").catch(() => null);
      if (list) setConversations(list);
      api.get<IntegrationView | null>("/api/integrations/vaultio").then(setIntegration).catch(() => {});
      void refreshTalent();
      return { ok: true, reply: reply && reply.role === "assistant" ? reply : null, error: null };
    } catch (err) {
      setMessages((prev) => prev.filter((message) => message.id !== optimistic.id));
      const message = errorMessage(err);
      setError(message);
      setDraft(content);
      return { ok: false, reply: null, error: message };
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [conversationId, sending, refreshTalent]);

  // A prompt typed on the landing page opens the chat and sends itself once
  // the first conversation has finished loading.
  useEffect(() => {
    if (initialPromptSentRef.current || !initialPrompt || loading || !conversationId) return;
    initialPromptSentRef.current = true;
    void send({ content: initialPrompt }).finally(() => onInitialPromptHandled?.());
  }, [initialPrompt, loading, conversationId, send, onInitialPromptHandled]);

  const handleConnect = useCallback(async () => {
    if (connecting) return;
    setConnecting(true);
    try {
      await startVaultioOAuth("chat");
    } catch (err) {
      setConnecting(false);
      onToast("bad", errorMessage(err));
      onOpenSettings();
    }
  }, [connecting, onToast, onOpenSettings]);

  const openReport = useCallback(async (missionId: string) => {
    try {
      const detail = await api.get<MissionDetail>(`/api/missions/${missionId}`);
      setPanels((prev) => [
        ...prev.filter((panel) => !(panel.kind === "report" && panel.mission.id === missionId)),
        { id: `report-${missionId}`, kind: "report", mission: detail.mission, report: detail.report, approvals: detail.approvals ?? [] },
      ]);
    } catch (err) { onToast("bad", errorMessage(err)); }
  }, [onToast]);

  const refreshMission = useCallback(async (missionId: string) => {
    try {
      const detail = await api.get<MissionDetail>(`/api/missions/${missionId}`);
      setPanels((prev) => {
        const index = prev.findIndex((panel) => (panel.kind === "mission" || panel.kind === "report") && panel.mission.id === missionId);
        if (index < 0) return [...prev, { id: `mission-${missionId}-${Date.now()}`, kind: "mission", mission: detail.mission }];
        const next = [...prev];
        const panel = next[index];
        if (panel.kind === "report") {
          next[index] = { ...panel, mission: detail.mission, report: detail.report, approvals: detail.approvals ?? panel.approvals };
        } else if (panel.kind === "mission") {
          next[index] = { ...panel, mission: detail.mission };
        }
        return next;
      });
    } catch (err) { onToast("bad", errorMessage(err)); }
  }, [onToast]);

  const openApprovals = useCallback(async () => {
    try {
      const approvals = await api.get<ApprovalView[]>("/api/approvals");
      setPanels((prev) => [...prev.filter((panel) => panel.kind !== "approvals"), { id: `approvals-${Date.now()}`, kind: "approvals", approvals }]);
    } catch (err) { onToast("bad", errorMessage(err)); }
  }, [onToast]);

  const openLatestPitch = useCallback(async () => {
    try {
      const list = await api.get<PitchDraft[]>("/api/talent/pitches");
      if (!list.length) { onToast("info", "No pitch draft yet."); return; }
      setPanels((prev) => {
        const existing = prev.findIndex((panel) => panel.kind === "pitch" && panel.pitch.id === list[0].id);
        if (existing >= 0) return prev.map((panel, index) => (index === existing && panel.kind === "pitch" ? { ...panel, pitch: list[0] } : panel));
        return [...prev, { id: `pitch-${list[0].id}`, kind: "pitch", pitch: list[0] }];
      });
    } catch (err) { onToast("bad", errorMessage(err)); }
  }, [onToast]);

  const openLatestResearch = useCallback(async () => {
    try {
      const list = await api.get<CompanyResearchReport[]>("/api/talent/research");
      if (!list.length) { onToast("info", "No company research yet."); return; }
      setPanels((prev) => {
        const existing = prev.findIndex((panel) => panel.kind === "research" && panel.report.id === list[0].id);
        if (existing >= 0) return prev.map((panel, index) => (index === existing && panel.kind === "research" ? { ...panel, report: list[0] } : panel));
        return [...prev, { id: `research-${list[0].id}`, kind: "research", report: list[0] }];
      });
    } catch (err) { onToast("bad", errorMessage(err)); }
  }, [onToast]);

  const cardActions: CardActions = useMemo(() => ({
    busy: sending,
    send,
    connect: handleConnect,
    openSettings: onOpenSettings,
    toast: onToast,
    openReport,
    openApprovals,
    refreshMission,
  }), [sending, send, handleConnect, onOpenSettings, onToast, openReport, openApprovals, refreshMission]);

  const handleAction = useCallback((action: MessageAction) => {
    switch (action.kind) {
      case "connect":
        void handleConnect();
        break;
      case "screen_role":
        if (action.role_id) void send({ content: action.label, action: "screen_role", role_id: action.role_id });
        else if (action.prompt) void send({ content: action.prompt, action: "screen_role" });
        else void send({ content: "Screen the applicants", action: "screen_role" });
        break;
      case "research_job":
        if (action.job_id) void send({ content: action.label, action: "research_job", job_id: action.job_id });
        break;
      case "source_jobs": {
        const label = action.job_scope === "web"
          ? "Find jobs across the net"
          : action.job_scope === "vaultio"
            ? "Find jobs in Vaultio"
            : action.label || "Find jobs";
        void send({
          content: label,
          action: "source_jobs",
          ...(action.job_scope ? { job_scope: action.job_scope } : {}),
        });
        break;
      }
      case "refresh_evidence":
        void send({ content: "Refresh my report", action: "refresh_evidence" });
        break;
      case "draft_pitch": {
        const prompt = action.prompt || "Draft my pitch";
        void send({
          content: prompt,
          action: "draft_pitch",
          ...(action.report_id ? { research_report_id: action.report_id } : {}),
        });
        break;
      }
      case "open_report":
        if (action.mission_id) void openReport(action.mission_id);
        break;
      case "open_mission":
        if (action.mission_id) void refreshMission(action.mission_id);
        break;
      case "open_approvals":
        void openApprovals();
        break;
      case "open_pitch":
        void openLatestPitch();
        break;
      case "open_research":
        void openLatestResearch();
        break;
      case "open_schedules":
      case "open_profile":
        onOpenSettings();
        break;
      case "open_computer":
        onToast("info", "Xeera's activity is recorded in the audit ledger.");
        break;
      case "follow_up_pending":
        void send({ content: "Follow up with candidates who haven't taken the assessment", action: "follow_up_pending" });
        break;
      case "follow_up_status":
        void send({ content: "Who hasn't taken the assessment yet?", action: "follow_up_status" });
        break;
      default:
        if (action.prompt) void send({ content: action.prompt });
        else if (action.label) void send({ content: action.label });
    }
  }, [send, handleConnect, onOpenSettings, onToast, openReport, refreshMission, openApprovals, openLatestPitch, openLatestResearch]);

  function flashVoiceHint() {
    setVoiceHint(true);
    window.setTimeout(() => setVoiceHint(false), 4000);
  }

  function resizeComposer(element: HTMLTextAreaElement | null) {
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  }

  /** Dictation into the composer. Tap toggles; press-and-hold works on mobile. */
  function startDictation() {
    const w = window as any;
    const SpeechRecognition = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      flashVoiceHint();
      return;
    }
    if (dictationRef.current) return;
    try {
      const recognition = new SpeechRecognition();
      recognition.lang = navigator.language || "en-US";
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;
      dictationBaseRef.current = draft.trim();
      recognition.onresult = (event: any) => {
        let transcript = "";
        for (let i = 0; i < event.results.length; i += 1) {
          transcript += `${event.results[i]?.[0]?.transcript ?? ""} `;
        }
        transcript = transcript.replace(/\s+/g, " ").trim();
        if (!transcript) return;
        const base = dictationBaseRef.current;
        setDraft(base ? `${base} ${transcript}` : transcript);
        window.requestAnimationFrame(() => resizeComposer(textareaRef.current));
      };
      recognition.onend = () => {
        if (dictationRef.current === recognition) dictationRef.current = null;
        setListening(false);
      };
      recognition.onerror = (event: any) => {
        const code = event?.error;
        if (code === "aborted" || code === "no-speech") return;
        if (dictationRef.current === recognition) dictationRef.current = null;
        setListening(false);
        flashVoiceHint();
      };
      dictationRef.current = recognition;
      setListening(true);
      recognition.start();
    } catch {
      dictationRef.current = null;
      setListening(false);
      flashVoiceHint();
    }
  }

  function stopDictation() {
    const recognition = dictationRef.current;
    dictationRef.current = null;
    setListening(false);
    try { recognition?.stop?.(); } catch { /* ignore */ }
  }

  function toggleVoice() {
    if (dictationRef.current) stopDictation();
    else startDictation();
  }

  // Mobile mic: hold to talk (release sends the words into the draft), or
  // quick-tap to toggle hands-free dictation.
  function onMicPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!isMobile) return;
    event.preventDefault();
    if (dictationRef.current) {
      holdStopRef.current = true;
      return;
    }
    holdStopRef.current = false;
    holdStartRef.current = Date.now();
    startDictation();
  }

  function onMicPointerUp() {
    if (!isMobile) return;
    if (holdStopRef.current) {
      holdStopRef.current = false;
      stopDictation();
      return;
    }
    if (Date.now() - holdStartRef.current >= 350) stopDictation();
  }

  function onChatScroll(event: ReactUIEvent<HTMLDivElement>) {
    const element = event.currentTarget;
    setShowScrollDown(element.scrollHeight - element.scrollTop - element.clientHeight > 220);
  }

  function scrollToBottom() {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }

  function onDraftChange(value: string, element: HTMLTextAreaElement) {
    setDraft(value);
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  }

  const connected = Boolean(integration && integration.status === "active");
  const needsReconnect = integration?.status === "reauthorization_required" || integration?.status === "error";
  const firstName = session.user.display_name.split(" ")[0] || session.user.display_name;
  const stepLabel = talentView ? STEP_LABEL[talentView.step] ?? talentView.step : null;
  const composerPlaceholder = sending
    ? "Xeera is working…"
    : isMobile
      ? "Hold to speak, tap to type"
      : session.account_type === "talent"
        ? "Message Xeera…"
        : "Which role should I screen?";

  const renderConversationRows = (afterSelect?: () => void) => conversations.map((conversation) => {
    const active = conversation.id === conversationId;
    const title = conversation.title?.trim() || "New conversation";
    return (
      <div key={conversation.id} className={`chat-sidebar-row chat-sidebar-row${active ? " active" : ""}`}>
        <button
          type="button"
          className="chat-sidebar-item"
          aria-current={active ? "true" : undefined}
          title={title}
          onClick={() => {
            void selectConversation(conversation.id);
            afterSelect?.();
          }}
        >
          <span className="chat-sidebar-item-title">{title.slice(0, 60)}</span>
          {conversation.last_message ? <span className="chat-sidebar-item-preview">{plainPreview(conversation.last_message).slice(0, 80)}</span> : null}
        </button>
        <button
          type="button"
          className="chat-sidebar-delete"
          aria-label={`Delete ${title}`}
          title="Delete conversation"
          disabled={deletingId === conversation.id}
          onClick={(event) => {
            event.stopPropagation();
            void deleteConversation(conversation.id);
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v5M14 11v5" />
          </svg>
        </button>
      </div>
    );
  });

  return (
    <div className="chat-shell">
      <aside className="chat-sidebar" aria-label="Conversations">
        <div className="chat-sidebar-head">
          <span className="chat-sidebar-title">Chats</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void newChat()}>+ New</button>
        </div>
        <nav className="chat-sidebar-list">
          {renderConversationRows()}
        </nav>
      </aside>

      <div className="chat-main">
      {isMobile ? (
        <header className="m-head">
          <button type="button" className="m-circle-btn" onClick={() => setDrawerOpen(true)} aria-label="Conversations" title="Chats">
            <MenuIcon />
          </button>
          <button type="button" className="m-agent-pill" onClick={() => setDrawerOpen(true)} aria-label="Xeera — switch conversation" title="Conversations">
            <span className="m-agent-avatar"><XeeraFace size={32} mood={sending ? "thinking" : "idle"} /></span>
            <span className="m-agent-row">
              <span className="m-agent-name">Xeera</span>
              <ChevronRightIcon />
            </span>
          </button>
        </header>
      ) : null}
      <div className="chat-toolbar">
        <select
          className="conversation-select"
          aria-label="Conversation"
          value={conversationId ?? ""}
          onChange={(event) => void selectConversation(event.target.value)}
        >
          {conversations.map((conversation) => (
            <option key={conversation.id} value={conversation.id}>
              {conversation.title?.slice(0, 60) || "New conversation"}
            </option>
          ))}
        </select>
        {stepLabel ? <span className="step-pill">{stepLabel}</span> : null}
        <div className="chat-toolbar-actions">
          {messages.length > 0 || panels.length > 0 ? (
            <button type="button" className="btn btn-ghost btn-sm" disabled={clearing || sending} onClick={() => void clearChat()}>
              {clearing ? "Clearing…" : "Clear chat"}
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost btn-sm chat-toolbar-new" onClick={() => void newChat()}>+ New chat</button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={!conversationId || deletingId === conversationId || sending}
            onClick={() => conversationId && void deleteConversation(conversationId)}
          >
            {deletingId === conversationId ? "Deleting…" : "Delete"}
          </button>
        </div>
      </div>

      <div className="chat-scroll" onScroll={onChatScroll}>
        <div className="chat-inner">
          {loading ? (
            <div className="chat-loading"><Spinner label="Loading your conversation…" /></div>
          ) : (
            <>
              {messages.length === 0 && panels.length === 0 ? (
                <div className="welcome">
                  <div className="welcome-badge">Xeera · by Vaultio</div>
                  <h1 className="welcome-title">Hi {firstName}.</h1>
                  {session.account_type === "talent" ? (
                    <p className="welcome-text">
                      {talentView?.next_question
                        ? talentView.next_question
                        : "I'm Xeera. Tell me what you're trying to make happen — a role, a pivot, a company you're curious about — and I'll do the digging. No forms, no fluff."}
                    </p>
                  ) : (
                    <p className="welcome-text">
                      I'm Xeera. Bring me a role and I'll read the Vaultio evidence, tell you honestly what's proven and what isn't, and never contact or reject anyone without your say-so.
                    </p>
                  )}
                  <div className="welcome-chips">
                    {session.account_type === "talent" ? (
                      <>
                        {talentView?.step === "connect" ? <button type="button" className="chip" disabled={connecting} onClick={() => void handleConnect()}>{connecting ? "Opening Vaultio…" : "Connect Vaultio"}</button> : null}
                        {talentView?.step === "jobs" ? <button type="button" className="chip" onClick={() => void send({ content: "Find jobs", action: "source_jobs" })}>Find jobs</button> : null}
                        {talentView?.step === "research" ? <button type="button" className="chip" onClick={() => void send({ content: "Find jobs", action: "source_jobs" })}>Find jobs</button> : null}
                        {talentView?.step === "pitch" ? <button type="button" className="chip" onClick={() => void send({ content: "Draft my pitch", action: "draft_pitch" })}>Draft my pitch</button> : null}
                        {talentView?.step === "ready" ? <button type="button" className="chip" onClick={() => void openLatestPitch()}>Open my pitch</button> : null}
                        <button type="button" className="chip" onClick={() => void send({ content: "What's your honest take on the job market right now?" })}>Get your honest take</button>
                        <button type="button" className="chip" onClick={() => void send({ content: "What can you do?" })}>What can you do?</button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="chip" onClick={() => void send({ content: "Screen the applicants" })}>Screen the applicants</button>
                        <button type="button" className="chip" onClick={() => void send({ content: "Follow up with candidates who haven't taken the assessment", action: "follow_up_pending" })}>Follow up with pending candidates</button>
                        <button type="button" className="chip" onClick={() => void openApprovals()}>Approvals</button>
                        <button type="button" className="chip" onClick={() => void send({ content: "What's your honest take on hiring right now?" })}>Get your honest take</button>
                      </>
                    )}
                  </div>
                </div>
              ) : null}

              {messages.map((message) => (
                <MessageRow key={message.id} message={message} actions={cardActions} onAction={handleAction} busy={sending} />
              ))}

              {panels.map((panel) => {
                if (panel.kind === "mission") {
                  return <div key={panel.id} className="panel-row"><MissionStatusCardView mission={panel.mission} actions={cardActions} /></div>;
                }
                if (panel.kind === "report") {
                  return (
                    <div key={panel.id} className="panel-row">
                      <ReportPanelView mission={panel.mission} report={panel.report} approvals={panel.approvals} actions={cardActions} />
                    </div>
                  );
                }
                if (panel.kind === "approvals") {
                  return (
                    <div key={panel.id} className="panel-row">
                      {panel.approvals.length === 0 ? (
                        <section className="card card-compact"><div className="card-kicker">Approvals</div><p className="muted small">No assessment invitations yet. Open a completed screening report and choose “Prepare invitation” on a finding.</p></section>
                      ) : (
                        <div className="cards">
                          {panel.approvals.map((approval) => (
                            <ApprovalCardView key={`${approval.id}-${approval.status}-${approval.execution_status}-${approval.updated_at}`} approval={approval} actions={cardActions} onUpdated={(updated) => {
                              setPanels((prev) => prev.map((item) => item.kind === "approvals"
                                ? { ...item, approvals: item.approvals.map((a) => (a.id === updated.id ? updated : a)) }
                                : item.kind === "report"
                                  ? { ...item, approvals: item.approvals.map((a) => (a.id === updated.id ? updated : a)) }
                                  : item));
                            }} />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                }
                if (panel.kind === "pitch") {
                  return <div key={panel.id} className="panel-row"><PitchCardView pitch={panel.pitch} actions={cardActions} /></div>;
                }
                return <div key={panel.id} className="panel-row"><ResearchCardView card={{ type: "company_research", report: panel.report }} actions={cardActions} /></div>;
              })}

              {sending ? (
                <XeeraWorking
                  label={(() => {
                    const lastUser = [...messages].reverse().find((message) => message.role === "user");
                    return lastUser ? workingLabelFor(lastUser.content) : null;
                  })()}
                />
              ) : null}
              <div ref={endRef} />
            </>
          )}
        </div>
      </div>

      {isMobile && showScrollDown ? (
        <button type="button" className="scroll-down-btn" onClick={scrollToBottom} aria-label="Scroll to latest messages" title="Latest messages">
          <DownArrowIcon />
        </button>
      ) : null}

      <div className="composer-wrap">
        <div className="composer-inner">
          {!connected ? (
            <div className="connect-banner">
              <span>
                {needsReconnect
                  ? "Your Vaultio connection needs attention — reconnect to keep going."
                  : "Connect Vaultio so Xeera can read your verified data. You approve read-only access in Vaultio and come right back."}
              </span>
              <div className="connect-banner-actions">
                <button type="button" className="btn btn-primary btn-sm" disabled={connecting} onClick={() => void handleConnect()}>
                  {connecting ? "Opening Vaultio…" : needsReconnect ? "Reconnect Vaultio" : "Connect Vaultio"}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={onOpenSettings}>Use a key</button>
              </div>
            </div>
          ) : null}
          {voiceHint ? <div className="voice-hint">Voice input isn't available in this browser yet — type your message instead.</div> : null}
          {error ? <div className="composer-error">{error}</div> : null}
          <form
            className={`composer${sending ? " composer-working" : ""}${draft.trim() || sending ? " has-draft" : ""}`}
            onSubmit={(event) => {
              event.preventDefault();
              void send({ content: draft });
            }}
          >
            {isMobile ? (
              <button
                type="button"
                className="composer-plus"
                onClick={() => setPlusOpen((open) => !open)}
                aria-label="More actions"
                aria-expanded={plusOpen}
                title="More actions"
              >
                +
              </button>
            ) : null}
            <textarea
              ref={textareaRef}
              className="composer-input"
              rows={1}
              value={draft}
              disabled={sending || loading}
              placeholder={composerPlaceholder}
              aria-label="Message Xeera"
              onChange={(event) => onDraftChange(event.target.value, event.target)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send({ content: draft });
                }
              }}
            />
            <button
              type="button"
              className={`icon-btn${listening ? " listening" : ""}`}
              onClick={(event) => {
                // Mobile pointer presses use the hold/tap pointer handlers; only
                // keyboard/switch activation (detail === 0) toggles via click.
                if (!isMobile || event.detail === 0) toggleVoice();
              }}
              onPointerDown={onMicPointerDown}
              onPointerUp={onMicPointerUp}
              onPointerCancel={isMobile ? stopDictation : undefined}
              aria-label={listening ? "Stop voice input" : "Voice input"}
              aria-pressed={listening}
              title={isMobile ? "Hold to speak, or tap to toggle dictation" : "Voice input"}
            >
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="9" y="2" width="6" height="12" rx="3" />
                <path d="M5 10a7 7 0 0 0 14 0" />
                <path d="M12 17v5" />
              </svg>
            </button>
            <button type="submit" className="send-btn" disabled={sending || loading || !draft.trim()} aria-label={sending ? "Xeera is working" : "Send message"} aria-busy={sending}>
              {sending ? (
                <span className="spinner spinner-sm" aria-hidden="true" />
              ) : (
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 19V5" />
                  <path d="m5 12 7-7 7 7" />
                </svg>
              )}
            </button>
          </form>
          <p className="composer-foot">Xeera never sends messages, rejects candidates or invents evidence. You stay in control.</p>
        </div>
      </div>

      {isMobile && plusOpen ? (
        <div className="m-plus-menu" role="menu" aria-label="Quick actions">
          <button type="button" role="menuitem" onClick={() => { setPlusOpen(false); void newChat(); }}>New chat</button>
          {messages.length > 0 || panels.length > 0 ? (
            <button type="button" role="menuitem" disabled={clearing || sending} onClick={() => { setPlusOpen(false); void clearChat(); }}>Clear chat</button>
          ) : null}
          <button type="button" role="menuitem" onClick={() => { setPlusOpen(false); onOpenSettings(); }}>Settings</button>
        </div>
      ) : null}

      {isMobile ? (
        <nav className="m-dock-wrap" aria-label="Main navigation">
          <div className="m-dock">
            <button type="button" className="m-dock-item active" aria-current="page" aria-label="Chat" title="Chat">
              <ChatDockIcon />
            </button>
            <button type="button" className="m-dock-item" onClick={onOpenSettings} aria-label="Settings" title="Settings">
              <PersonDockIcon />
            </button>
          </div>
          <button type="button" className="m-dock-side" onClick={() => { setPlusOpen(false); void newChat(); }} aria-label="New chat" title="New chat">
            <ComposeDockIcon />
          </button>
        </nav>
      ) : null}
      </div>

      {isMobile && drawerOpen ? (
        <div className="m-drawer-backdrop" role="presentation" onClick={() => setDrawerOpen(false)}>
          <aside className="m-drawer" aria-label="Conversations" onClick={(event) => event.stopPropagation()}>
            <div className="m-drawer-head">
              <span className="m-drawer-title">Chats</span>
              <button type="button" className="m-drawer-new" onClick={() => { setDrawerOpen(false); void newChat(); }}>+ New chat</button>
            </div>
            <nav className="m-drawer-list">
              {renderConversationRows(() => setDrawerOpen(false))}
            </nav>
            <div className="m-drawer-foot">
              {messages.length > 0 || panels.length > 0 ? (
                <button type="button" className="m-drawer-action" disabled={clearing || sending} onClick={() => { void clearChat().then(() => setDrawerOpen(false)); }}>
                  {clearing ? "Clearing…" : "Clear chat"}
                </button>
              ) : null}
              <button
                type="button"
                className="m-drawer-action danger"
                disabled={!conversationId || deletingId === conversationId || sending}
                onClick={() => { if (conversationId) void deleteConversation(conversationId).then(() => setDrawerOpen(false)); }}
              >
                {deletingId === conversationId ? "Deleting…" : "Delete chat"}
              </button>
              <button type="button" className="m-drawer-action" onClick={() => { setDrawerOpen(false); onOpenSettings(); }}>Settings</button>
            </div>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
