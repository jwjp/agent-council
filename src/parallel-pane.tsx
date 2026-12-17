import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, Square, UsersRound, X } from "lucide-react";
import { api, external, persistDraft, subscribe } from "./api";
import { compactActivity, snapshotActivity } from "./companion-state";
import { useFileLink } from "./file-preview";
import { MarkdownContent } from "./markdown";
import { agentName, type Activity, type Job, type Snapshot } from "./types";
import { activityPhrase, nextPrompt, visibleActivityText } from "./pane-hints";
import { LoadingDots } from "./loading-dots";
import { advancePreview, boundedPreview, previewBody } from "./streamed-answer";
import { compactLegacyQuoteDraft, displayQuotedRequest, quotedRequest, restorePaneDraft, savedPaneDraft, type PaneQuote } from "./pane-quote";

export function ParallelPane({
  thread,
  folder,
  ko,
  agents,
  preferredAgent,
  mainSpeaker,
  quote,
  onQuoteReceived,
  sharedDraft,
  sharedJob,
  sharedEvents,
  onClose,
}: {
  thread: "review2" | "review3";
  folder: string;
  ko: boolean;
  agents: string[];
  preferredAgent: string;
  mainSpeaker: string;
  quote: PaneQuote | null;
  onQuoteReceived: () => void;
  sharedDraft: string | null;
  sharedJob: Job | null;
  sharedEvents: Activity[];
  onClose: () => void;
}) {
  const [state, setState] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState("");
  const [attachedQuote, setAttachedQuote] = useState<PaneQuote | null>(null);
  const [agent, setAgent] = useState(() => localStorage.getItem(`parallel-agent:${folder}:${thread}`) || preferredAgent);
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [shownPreview, setShownPreview] = useState("");
  const [shownSharedPreview, setShownSharedPreview] = useState("");
  const [sharedClock, setSharedClock] = useState(Date.now());
  const [animatedJob, setAnimatedJob] = useState<string | null>(null);
  const backupKey = `parallel-draft:${folder}:${thread}`;
  const quoteKey = `parallel-quote:${folder}:${thread}`;
  const draftRef = useRef("");
  const quoteRef = useRef<PaneQuote | null>(null);
  const seq = useRef(0);
  const currentJobId = useRef("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastQuoteId = useRef(0);
  const pendingRequest = useRef<{ text: string; id: string } | null>(null);
  const composing = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const messagesBox = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const openFile = useFileLink();
  const selectedAgent = agents.includes(agent) ? agent : preferredAgent;
  const busy = state?.job?.status === "running";
  const sharedIndex = (sharedJob?.broadcast_threads?.indexOf(thread) ?? -1) + 1;
  const sharedAgent = sharedIndex > 0 ? sharedJob?.broadcast_agents?.[sharedIndex] : undefined;
  const sharedRunning = sharedJob?.status === "running" && !!sharedAgent;
  const sharedStage = `proposal:${sharedIndex}`;
  const sharedPreview = sharedDraft?.trim() ? sharedDraft : sharedRunning ? sharedJob?.request || "" : "";
  const sharedAgentEvents = sharedRunning ? sharedEvents.filter((event) => event.job === sharedJob?.id && event.agent === sharedAgent && event.stage === sharedStage) : [];
  const sharedPhase = sharedAgentEvents.filter((event) => event.kind === "phase").at(-1)?.text || "";
  const sharedStart = sharedAgentEvents.find((event) => event.kind === "phase")?.time || sharedJob?.time || "";
  const sharedNote = sharedAgentEvents.filter((event) => event.kind === "note").at(-1);
  const sharedMessageEvent = sharedAgentEvents.filter((event) => event.kind === "message").at(-1)?.id;
  const sharedRequestIndex = state?.messages.reduce((last, message, index) => message.stage === "shared-request" && message.text === sharedJob?.request ? index : last, -1) ?? -1;
  const sharedReplySaved = sharedRequestIndex >= 0 && !!state?.messages.some((message, index) => index > sharedRequestIndex && message.stage === "shared-proposal");
  const sharedLive = !!sharedRunning && !sharedReplySaved && !busy;
  const sharedPreviewTarget = sharedLive ? previewBody(sharedNote?.text || "") : "";
  const sharedElapsed = sharedStart ? Math.max(0, Math.floor((sharedClock - Date.parse(sharedStart)) / 1000)) : 0;
  const sharedIntegrating = sharedRunning && sharedEvents.some((event) => event.job === sharedJob?.id && event.kind === "phase" && event.stage === "integration");
  const latestNote = (state?.activity || []).filter((event) => event.kind === "note" && event.job === state?.job?.id).at(-1);
  const finalMessage = state?.job?.status === "done" && state.messages.at(-1)?.role !== "You" ? state.messages.at(-1) : null;
  const previewTarget = busy ? previewBody(latestNote?.text || "") : animatedJob === state?.job?.id && finalMessage ? boundedPreview(finalMessage.text) : "";
  const showLiveAnswer = busy ? state?.messages.at(-1)?.role === "You" : !!finalMessage && animatedJob === state?.job?.id && shownPreview !== previewTarget;
  const status = busy ? (ko ? "단서 찾는 중" : "On the trail") : sharedIntegrating ? (ko ? "메인이 합치는 중" : "Main is combining") : sharedRunning && sharedPhase === "Done" ? (ko ? "제안 완료" : "Proposal ready") : sharedRunning ? (ko ? "함께 작업 중" : "Working together") : sharedJob?.status === "done" && sharedReplySaved ? (ko ? "제안 완료" : "Proposal ready") : sharedJob?.status === "failed" ? (ko ? "확인 필요" : "Needs attention") : sharedJob?.status === "cancelled" ? (ko ? "중지됨" : "Stopped") : sharedDraft !== null ? (ko ? "함께 대기 중" : "Ready together") : state?.job?.status === "failed" ? (ko ? "확인 필요" : "Needs attention") : state?.job?.status === "cancelled" ? (ko ? "중지됨" : "Stopped") : state?.job?.status === "interrupted" ? (ko ? "중단됨" : "Interrupted") : state?.job ? (ko ? "완료" : "Done") : "";
  const lastAction = (state?.activity || []).filter((event) => event.kind === "phase" || event.kind === "note" || event.kind === "tool").at(-1);
  const workStatus = activityPhrase(lastAction, ko);
  const hasAnswer = !!state?.messages.some((message) => message.role !== "You");
  const suggestion = busy ? "" : nextPrompt(hasAnswer || !!mainSpeaker, ko, hasAnswer ? undefined : mainSpeaker, (state?.messages || []).filter((message) => message.role === "You").map((message) => message.text));

  const refresh = useCallback(async () => {
    const request = ++seq.current;
    const next = await api<Snapshot>(`/state?thread=${thread}`);
    if (request !== seq.current) return;
    currentJobId.current = next.job?.id || "";
    setState((current) => ({ ...next, activity: current && current.job?.id === next.job?.id
      ? snapshotActivity(next.activity || [], current.activity || [], next.cursor)
      : next.activity }));
    return next;
  }, [thread]);

  useEffect(() => {
    let alive = true;
    const abort = new AbortController();
    void api<Snapshot>(`/state?thread=${thread}`).then((next) => {
      if (!alive) return;
      setState(next);
      currentJobId.current = next.job?.id || "";
      const saved = restorePaneDraft(next.draft, folder);
      const backup = sessionStorage.getItem(backupKey);
      const restored = backup ?? saved.draft;
      const legacy = compactLegacyQuoteDraft(restored, folder);
      const visibleDraft = legacy?.draft ?? restored;
      const storedQuote = sessionStorage.getItem(quoteKey);
      let savedQuote: PaneQuote | null = null;
      if (storedQuote) {
        try {
          const parsed = JSON.parse(storedQuote) as PaneQuote;
          if (parsed.folder === folder && typeof parsed.source === "string" && typeof parsed.excerpt === "string") savedQuote = parsed;
        } catch { sessionStorage.removeItem(quoteKey); }
      }
      const restoredQuote = legacy?.quote ?? savedQuote ?? saved.quote;
      setAttachedQuote(restoredQuote);
      quoteRef.current = restoredQuote;
      if (restoredQuote) sessionStorage.setItem(quoteKey, JSON.stringify(restoredQuote));
      setDraft(visibleDraft);
      draftRef.current = visibleDraft;
      sessionStorage.setItem(backupKey, visibleDraft);
      const storedDraft = savedPaneDraft(visibleDraft, restoredQuote);
      if (storedDraft !== next.draft) void persistDraft(folder, storedDraft, [], thread).catch((reason) => setError(String(reason)));
      void subscribe(next.cursor, abort.signal, (event) => {
        if (event.job) setState((current) => current?.job?.id === event.job
          ? { ...current, activity: compactActivity([...current.activity, event]) }
          : current);
        if (event.job === currentJobId.current && (event.kind === "message" || event.kind === "done")) void refresh().catch((reason) => setError(String(reason)));
      }, () => {});
    }).catch((reason) => { if (alive) setError(String(reason)); });
    return () => { alive = false; abort.abort(); seq.current++; };
  }, [folder, thread, refresh]);
  useEffect(() => {
    const id = setInterval(() => void refresh().catch((reason) => setError(String(reason))), busy ? 1500 : 5000);
    return () => clearInterval(id);
  }, [busy, refresh]);
  useEffect(() => {
    if (sharedJob?.id) void refresh().catch((reason) => setError(String(reason)));
  }, [sharedJob?.id, sharedMessageEvent, refresh]);
  useEffect(() => {
    if (!sharedLive) return;
    const id = setInterval(() => setSharedClock(Date.now()), 1000);
    return () => clearInterval(id);
  }, [sharedLive]);
  useEffect(() => {
    setShownSharedPreview("");
  }, [sharedJob?.id]);
  useEffect(() => {
    if (!sharedPreviewTarget) return;
    const id = setInterval(() => setShownSharedPreview((current) => advancePreview(current, sharedPreviewTarget)), 45);
    return () => clearInterval(id);
  }, [sharedPreviewTarget]);
  useEffect(() => {
    if (!quote || quote.folder !== folder || !state || lastQuoteId.current === quote.id) return;
    lastQuoteId.current = quote.id;
    setAttachedQuote(quote);
    quoteRef.current = quote;
    sessionStorage.setItem(quoteKey, JSON.stringify(quote));
    if (!draftRef.current.trim()) {
      const next = ko ? `${quote.source}의 방금 답변을 검토해줘` : `Review the last answer from ${quote.source}`;
      changeDraft(next);
    } else {
      void persistDraft(folder, savedPaneDraft(draftRef.current, quote), [], thread).catch((reason) => setError(String(reason)));
    }
    onQuoteReceived();
    input.current?.focus();
  }, [quote?.id, state, folder, thread]);
  useEffect(() => {
    if (busy && state?.job?.id) {
      setAnimatedJob(state.job.id);
      setShownPreview("");
    }
  }, [busy, state?.job?.id]);
  useEffect(() => {
    if (!previewTarget) return;
    const id = setInterval(() => setShownPreview((current) => advancePreview(current, previewTarget)), 45);
    return () => clearInterval(id);
  }, [previewTarget]);
  useEffect(() => {
    const box = messagesBox.current;
    if (box && stickToBottom.current) box.scrollTop = box.scrollHeight;
  }, [state?.messages.length, shownPreview, shownSharedPreview, showLiveAnswer, sharedLive]);
  useEffect(() => {
    const box = messagesBox.current;
    if (!box) return;
    let wasVisible = box.getBoundingClientRect().height > 0;
    const observer = new ResizeObserver(() => {
      const visible = box.getBoundingClientRect().height > 0;
      if (visible && !wasVisible && stickToBottom.current) {
        box.scrollTop = box.scrollHeight;
      }
      wasVisible = visible;
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [thread]);
  useEffect(() => {
    const flush = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      void persistDraft(folder, savedPaneDraft(draftRef.current, quoteRef.current), [], thread);
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("blur", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("blur", flush);
      flush();
    };
  }, [folder, thread]);

  const changeDraft = (text: string) => {
    setDraft(text);
    draftRef.current = text;
    sessionStorage.setItem(backupKey, text);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void persistDraft(folder, savedPaneDraft(text, quoteRef.current), [], thread).catch((reason) => setError(String(reason))), 400);
  };
  const send = async () => {
    if (composing.current || sending || busy || !draft.trim() || !selectedAgent) return;
    setSending(true);
    stickToBottom.current = true;
    setError("");
    try {
      const text = quotedRequest(draft, attachedQuote);
      if (pendingRequest.current?.text !== text) pendingRequest.current = { text, id: crypto.randomUUID() };
      await api("/jobs", { thread, agent: selectedAgent, request: text, request_id: pendingRequest.current.id });
      pendingRequest.current = null;
      setAttachedQuote(null);
      quoteRef.current = null;
      sessionStorage.removeItem(quoteKey);
      changeDraft("");
      await refresh();
      input.current?.focus();
    } catch (reason) { setError(String(reason)); }
    finally { setSending(false); }
  };

  return <section className={`parallel-pane ${thread}`} aria-label={ko ? "독립 작업 패널" : "Independent work pane"}>
    <header className="parallel-head">
      <span className="parallel-number">{thread === "review2" ? "02" : "03"}</span>
      <select aria-label={ko ? "이 패널의 에이전트" : "Agent for this pane"} value={selectedAgent} disabled={sharedRunning} onChange={(event) => {
        setAgent(event.target.value);
        localStorage.setItem(`parallel-agent:${folder}:${thread}`, event.target.value);
      }}>
        {agents.map((name) => <option key={name} value={name}>{agentName(name, state?.agent_labels)}</option>)}
      </select>
      <span className={busy || sharedRunning ? "parallel-status running" : "parallel-status"}>{status}{(busy || sharedIntegrating || sharedRunning && sharedPhase !== "Done") && <LoadingDots />}</span>
      <button className="icon-button" title={ko ? "패널 닫기" : "Close pane"} onClick={onClose}><X size={15} /></button>
    </header>
    <div className="parallel-messages scrollable" ref={messagesBox} onScroll={(event) => {
      const box = event.currentTarget;
      if (box.clientHeight > 0) {
        const overflow = box.scrollHeight - box.clientHeight;
        stickToBottom.current = overflow <= 1 || (box.scrollTop > 0 && overflow - box.scrollTop < 80);
      }
    }}>
      {!!state?.messages_omitted && <p className="conversation-omitted">{ko ? `이전 메시지 ${state.messages_omitted}개는 저장되어 있습니다.` : `${state.messages_omitted} earlier messages are saved.`}</p>}
      {!state?.messages.length && <div className="parallel-empty">{ko ? "작업을 시작하거나 다른 패널에 대해 물어보세요." : "Start a task or ask about another pane."}</div>}
      {state?.messages.map((message, index) => showLiveAnswer && finalMessage === message ? null : <article key={index} className={message.role === "You" ? "parallel-message user" : "parallel-message"}>
        <div className="parallel-author">{message.role === "You" ? (ko ? "나" : "You") : agentName(message.role, state.agent_labels)} <time>{message.time ? new Date(message.time).toLocaleTimeString(ko ? "ko-KR" : "en-US", { hour: "2-digit", minute: "2-digit" }) : ""}</time></div>
        {message.role === "You" ? <PaneUserMessage text={message.text} ko={ko} /> : <MarkdownContent text={message.text} onFile={openFile} onWeb={(url) => void external(url)} />}
      </article>)}
      {showLiveAnswer && <article className="parallel-message parallel-live-answer" aria-live="polite">
        <div className="parallel-author">{agentName(selectedAgent, state?.agent_labels)}</div>
        {busy && <div className="parallel-working"><span className="pulse-dot" />{workStatus}<LoadingDots />{lastAction?.kind === "tool" && visibleActivityText(lastAction) ? <span> · {visibleActivityText(lastAction).slice(0, 120)}</span> : null}</div>}
        {!!shownPreview && <MarkdownContent text={shownPreview} onFile={openFile} onWeb={(url) => void external(url)} />}
      </article>}
      {sharedLive && <article className="parallel-message parallel-live-answer" aria-live="polite">
        <div className="parallel-author">{agentName(sharedAgent || selectedAgent, state?.agent_labels)}</div>
        <div className="parallel-working"><span className="pulse-dot" />{sharedPhase === "Done" ? (ko ? "제안 완료 · 다른 AI를 기다리는 중" : "Proposal ready · waiting for other agents") : (ko ? "이 패널에서 작업 중" : "Working in this pane")}{sharedPhase !== "Done" && <LoadingDots />}{sharedPhase !== "Done" && <span> · {Math.floor(sharedElapsed / 60)}:{String(sharedElapsed % 60).padStart(2, "0")}</span>}</div>
        {!!shownSharedPreview && <MarkdownContent text={shownSharedPreview} onFile={openFile} onWeb={(url) => void external(url)} />}
      </article>}
    </div>
    {error && <div className="parallel-error" role="alert">{error}</div>}
    {sharedDraft !== null ? <div className="parallel-compose shared" aria-label={ko ? "메인 요청 미리보기" : "Main request preview"}>
      <div className="parallel-shared-head"><UsersRound size={13} /><strong>{sharedRunning ? status : (ko ? "메인 입력 공유" : "Shared from main")}</strong><span>{ko ? "이 패널의 초안은 보관됩니다" : "Your pane draft is saved"}</span></div>
      <textarea value={sharedPreview} readOnly tabIndex={-1} aria-label={ko ? "메인에서 보낼 요청" : "Request from main"} placeholder={ko ? "메인에 입력하면 여기도 같이 표시됩니다" : "Type in the main pane to preview the request here"} rows={2} />
      <div className="parallel-shared-foot">{sharedIntegrating ? (ko ? "각 AI의 결과를 메인에서 합치고 있어요" : "The main AI is combining the results") : sharedRunning && sharedPhase === "Done" ? (ko ? "이 AI는 마쳤어요. 다른 AI를 기다리고 있어요" : "This AI is done; waiting for the others") : sharedRunning ? (ko ? "결과는 메인 패널에서 확인할 수 있어요" : "Results appear in the main pane") : (ko ? "메인에서 보내면 이 AI도 함께 시작해요" : "Send from main to start this AI too")}</div>
    </div> : <div className={"parallel-compose" + (attachedQuote ? " with-quote" : "")}>
      {attachedQuote && <div className="parallel-quote"><span>{ko ? `${attachedQuote.source} 답변 첨부` : `${attachedQuote.source} answer attached`}</span><button type="button" aria-label={ko ? "첨부한 답변 빼기" : "Remove attached answer"} onClick={() => { setAttachedQuote(null); quoteRef.current = null; sessionStorage.removeItem(quoteKey); changeDraft(draftRef.current); }}><X size={12} /></button></div>}
      <textarea ref={input} value={draft} placeholder={suggestion || (ko ? "다음 질문을 입력하세요…" : "Ask a follow-up…")} onChange={(event) => changeDraft(event.target.value)} onCompositionStart={() => { composing.current = true; }} onCompositionEnd={(event) => { composing.current = false; changeDraft(event.currentTarget.value); }} onKeyDown={(event) => {
        if (event.key === "Tab" && suggestion && !draft.trim() && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
          event.preventDefault();
          changeDraft(suggestion);
          return;
        }
        if (event.key === "Enter" && event.altKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
          event.preventDefault();
          const target = event.currentTarget, start = target.selectionStart, end = target.selectionEnd;
          changeDraft(target.value.slice(0, start) + "\n" + target.value.slice(end));
          requestAnimationFrame(() => target.setSelectionRange(start + 1, start + 1));
        } else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) {
          event.preventDefault();
          void send();
        }
      }} rows={3} />
      {!draft.trim() && suggestion && <kbd className="suggestion-key" aria-hidden="true">Tab</kbd>}
      {busy ? <button className="send-button stop" title={ko ? "작업 중지" : "Stop"} onClick={() => void api(`/jobs/${state!.job!.id}/cancel`, {}).catch((reason) => setError(String(reason)))}><Square size={13} fill="currentColor" /></button>
        : <button className="send-button" aria-label={ko ? "보내기" : "Send"} disabled={!draft.trim() || sending || !selectedAgent} onClick={() => void send()}><ArrowUp size={18} /></button>}
    </div>}
  </section>;
}

function PaneUserMessage({ text, ko }: { text: string; ko: boolean }) {
  const quoted = displayQuotedRequest(text);
  if (!quoted) return <p>{text}</p>;
  return <><p>{quoted.prompt}</p><details className="parallel-sent-quote"><summary>{ko ? `${quoted.source} 답변 첨부` : `${quoted.source} answer attached`}</summary><pre>{quoted.excerpt}</pre></details></>;
}
