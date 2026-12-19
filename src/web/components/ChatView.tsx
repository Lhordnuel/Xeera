import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
}: {
  session: SessionInfo;
  onOpenSettings: () => void;
  onToast: (tone: "good" | "bad" | "info", message: string) => void;
  oauthNotice: string | null;
}) {
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [panels, setPanels] = useState<Panel[]>([]);
  const [integration, setIntegration] = useState<IntegrationView | null>(null);
  const [talentView, setTalentView] = useState<TalentIntakeView | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [voiceHint, setVoiceHint] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Read by the mission-poll loop without re-subscribing it on every keystroke.
  const sendingRef = useRef(false);
  const messagesRef = useRef<MessageView[]>([]);

  useEffect(() => { messagesRef.current = messages; }, [messages]);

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

  const send = useCallback(async (payload: { content: string; action?: string; role_id?: string; job_id?: string; job_scope?: JobScope }) => {
    const content = payload.content.trim();
    if (!content || !conversationId || sending) return;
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
    } catch (err) {
      setMessages((prev) => prev.filter((message) => message.id !== optimistic.id));
      setError(errorMessage(err));
      setDraft(content);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [conversationId, sending, refreshTalent]);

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
      setPanels((prev) => [...prev, { id: `pitch-${list[0].id}-${Date.now()}`, kind: "pitch", pitch: list[0] }]);
    } catch (err) { onToast("bad", errorMessage(err)); }
  }, [onToast]);

  const openLatestResearch = useCallback(async () => {
    try {
      const list = await api.get<CompanyResearchReport[]>("/api/talent/research");
      if (!list.length) { onToast("info", "No company research yet."); return; }
      setPanels((prev) => [...prev, { id: `research-${list[0].id}-${Date.now()}`, kind: "research", report: list[0] }]);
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
      case "draft_pitch":
        void send({ content: "Draft my pitch", action: "draft_pitch" });
        break;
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

  function toggleVoice() {
    const w = window as any;
    const SpeechRecognition = w.SpeechRecognition ?? w.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceHint(true);
      window.setTimeout(() => setVoiceHint(false), 4000);
      return;
    }
    try {
      const recognition = new SpeechRecognition();
      recognition.lang = navigator.language || "en-US";
      recognition.interimResults = false;
      recognition.maxAlternatives = 1;
      recognition.onresult = (event: any) => {
        const text = Array.from(event.results as ArrayLike<any>)
          .map((result: any) => result?.[0]?.transcript ?? "")
          .join(" ")
          .trim();
        if (text) setDraft((current) => (current ? `${current} ${text}` : text));
      };
      recognition.onend = () => setListening(false);
      recognition.onerror = () => { setListening(false); setVoiceHint(true); };
      setListening(true);
      recognition.start();
    } catch {
      setVoiceHint(true);
    }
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

  return (
    <div className="chat-shell">
      <aside className="chat-sidebar" aria-label="Conversations">
        <div className="chat-sidebar-head">
          <span className="chat-sidebar-title">Chats</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void newChat()}>+ New</button>
        </div>
        <nav className="chat-sidebar-list">
          {conversations.map((conversation) => {
            const active = conversation.id === conversationId;
            return (
              <button
                key={conversation.id}
                type="button"
                className={`chat-sidebar-item${active ? " active" : ""}`}
                aria-current={active ? "true" : undefined}
                title={conversation.title ?? "New conversation"}
                onClick={() => void selectConversation(conversation.id)}
              >
                <span className="chat-sidebar-item-title">{conversation.title?.slice(0, 60) || "New conversation"}</span>
                {conversation.last_message ? <span className="chat-sidebar-item-preview">{conversation.last_message.slice(0, 80)}</span> : null}
              </button>
            );
          })}
        </nav>
      </aside>

      <div className="chat-main">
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
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void newChat()}>+ New chat</button>
      </div>

      <div className="chat-scroll">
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
                        : "Tell me what you're looking for and I'll take it from there — verified evidence, sourced jobs, cited company research and a pitch you approve before anything leaves Xeera."}
                    </p>
                  ) : (
                    <p className="welcome-text">
                      Tell me which role to screen — for example “Screen the applicants for Appointment Sitter”. I'll read the Vaultio records, label every requirement honestly and never contact or reject anyone.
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
                        <button type="button" className="chip" onClick={() => void send({ content: "What can you do?" })}>What can you do?</button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="chip" onClick={() => void send({ content: "Screen the applicants" })}>Screen the applicants</button>
                        <button type="button" className="chip" onClick={() => void send({ content: "Follow up with candidates who haven't taken the assessment", action: "follow_up_pending" })}>Follow up with pending candidates</button>
                        <button type="button" className="chip" onClick={() => void openApprovals()}>Approvals</button>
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
            className={`composer${sending ? " composer-working" : ""}`}
            onSubmit={(event) => {
              event.preventDefault();
              void send({ content: draft });
            }}
          >
            <textarea
              ref={textareaRef}
              className="composer-input"
              rows={1}
              value={draft}
              disabled={sending || loading}
              placeholder={sending ? "Xeera is working…" : session.account_type === "talent" ? "Message Xeera…" : "Which role should I screen?"}
              aria-label="Message Xeera"
              onChange={(event) => onDraftChange(event.target.value, event.target)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send({ content: draft });
                }
              }}
            />
            <button type="button" className={`icon-btn ${listening ? "listening" : ""}`} onClick={toggleVoice} aria-label="Voice input" title="Voice input">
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
      </div>
    </div>
  );
}
