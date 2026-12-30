import { useState } from "react";
import { Platform, TextInput, View } from "react-native";
import { CalendarClock, Check, CheckCircle2, ChevronDown, ChevronUp, CircleHelp, Clock3, Eye, GitBranch, ListChecks,
  MessageCircle, PauseCircle, RefreshCw, Send, ShieldCheck } from "lucide-react-native";
import type { CodeRun, Decision, Job, Task, Tasks } from "../types";
import { uuid } from "../lib/platform";
import { useResource, useSession } from "../lib/session";
import { problem } from "../lib/client";
import { when } from "../lib/library";
import { bodyFont, mono, raised, useTheme } from "../lib/theme";
import { Body, Button, Empty, Heading, Label, Notice, Page, Round, Row, Segments, Top } from "../components/ui/controls";

function Review({ decision }: { decision: Decision }) {
  const { client, open, refresh } = useSession();
  const t = useTheme();
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  const question = decision.kind === "question";
  const options = decision.kind === "approval" ? ["once", "reject"] : decision.options;
  const label = (text: string) => decision.kind !== "approval" ? text : text === "once" ? "Allow once" : "Reject";
  async function submit() {
    if (!answer.trim() || busy || done) return;
    setBusy(true);
    setError("");
    try {
      await client.send("answer", { id: decision.id, run: decision.run, answer: answer.trim() });
      setDone(true);
      await refresh();
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }
  return <View style={[raised(t), { padding: 15, borderRadius: 14, gap: 10, marginBottom: 12 }]}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
      {question ? <CircleHelp size={17} color={t.accent} /> : <ShieldCheck size={17} color={t.amber} />}
      <Label bold size={14} tone={question ? "accent" : "amber"} style={{ flex: 1 }}>
        {question ? "Question" : decision.kind === "limit" ? "Usage limit" : "Permission request"}
      </Label>
      {decision.chat && <Round bare label="Related chat" icon={MessageCircle} onPress={() => open({ screen: "chat", id: decision.chat })} />}
    </View>
    <Label bold>{decision.title}</Label>
    <Label selectable style={{ fontFamily: question ? undefined : mono }} size={question ? 16 : 14}>{decision.detail}</Label>
    {decision.expires && <Label size={13} tone="dim">Expires {new Date(decision.expires).toLocaleTimeString()}</Label>}
    {done ? <Label tone="accent">Answer sent</Label> : !client.writable ?
      <Label size={14} tone="dim">Use your computer to respond to this request.</Label> : <>
        {options.map(option => <Button key={option} compact title={label(option)} icon={answer === option ? Check : undefined}
          kind={answer === option ? "secondary" : "quiet"} disabled={busy} onPress={() => setAnswer(option)} />)}
        {question && <TextInput accessibilityLabel="Your answer" editable={!busy} value={answer} onChangeText={setAnswer}
          multiline placeholder="Your answer…" placeholderTextColor={t.dim} maxLength={4000}
          style={{ backgroundColor: t.wash, padding: 13, color: t.ink, fontSize: 16, fontFamily: bodyFont, borderRadius: 10, maxHeight: 145 }} />}
        <Notice text={error} />
        <Button disabled={busy || !answer.trim()} icon={question ? Send : ShieldCheck} onPress={submit}
          title={busy ? "Sending…" : question ? "Send answer" : answer ? "Confirm · " + label(answer) : "Choose a response"} />
      </>}
  </View>;
}

function CodeActivity({ id, working }: { id: string; working: boolean }) {
  const { client } = useSession();
  const t = useTheme();
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [attempt, setAttempt] = useState<{ text: string; key: string; kind: string }>();
  const [error, setError] = useState("");
  const query = "?id=" + encodeURIComponent(id);
  const state = useResource<{ run: CodeRun | null }>("run" + query, working ? 2400 : 0);
  const run = state.data?.run;
  async function submit(kind: "queue" | "steer") {
    if (sending || !text.trim()) return;
    setSending(true);
    setError("");
    const input = attempt?.text === text && attempt.kind === kind ? attempt : { key: uuid(), text, kind };
    setAttempt(input);
    try {
      await client.send("followup" + query, input);
      setText("");
      setAttempt(undefined);
      state.refresh();
    } catch (e) { setError(problem(e)); }
    finally { setSending(false); }
  }
  if (!run) return <Notice text={state.error} retry={state.refresh} />;
  return <View style={{ gap: 8 }}>
    <Label bold>{run.lost ? "Worker disconnected" : run.phase}</Label>
    <Label size={13} tone="dim">{[run.model, run.calls + " calls", run.tokens.toLocaleString() + " tokens"].join("  ·  ")}</Label>
    {run.steps.map((step, index) => <View key={index} style={{ flexDirection: "row", gap: 6 }}>
      <Label size={13} style={{ flex: 1 }}>{step.name}</Label>
      <Label size={13} tone={step.state === "error" ? "red" : "dim"}>{step.state}</Label>
    </View>)}
    {run.followUps.map((note, index) => <View key={index} style={{ padding: 10, borderRadius: 12, backgroundColor: t.card }}>
      <Label size={13} tone="dim">{note.kind === "steer" ? "Correction" : "Follow-up"} · {note.status}</Label>
      <Label size={15}>{note.text}</Label>
    </View>)}
    <Notice text={error || state.error} retry={state.refresh} />
    {client.writable && run.active && <>
      <TextInput accessibilityLabel="Coding task follow-up" editable={!sending} value={text} onChangeText={setText}
        multiline placeholder="Add instructions…" placeholderTextColor={t.dim} maxLength={8000}
        style={{ backgroundColor: t.card, fontFamily: bodyFont, borderRadius: 10, padding: 12, color: t.ink, fontSize: 16, maxHeight: 120 }} />
      <Button compact title="Queue follow-up" icon={Send} disabled={sending || !text.trim()} onPress={() => submit("queue")} />
      {run.steer && <Button kind="quiet" compact title="Correct the current run" disabled={sending || !text.trim()} onPress={() => submit("steer")} />}
    </>}
  </View>;
}

function TaskRow({ item }: { item: Task }) {
  const { open } = useSession();
  const [expanded, setExpanded] = useState(false);
  const t = useTheme();
  const Icon = item.status === "Working" ? Clock3 : item.status === "Ready for review" ? Eye :
    item.status === "Needs input" ? CircleHelp : CheckCircle2;
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return <View>
    <Row icon={<Icon size={22} color={item.status === "Needs input" ? t.amber : t.accent} />} title={item.title || item.agent}
      detail={[item.status, item.garden, when(item.date)].filter(Boolean).join("  ·  ")} onPress={() => setExpanded(!expanded)}
      end={<Chevron color={t.dim} size={17} />} />
    {expanded && <View style={{ gap: 9, paddingVertical: 14, paddingHorizontal: 12, backgroundColor: t.wash, borderRadius: 11, marginTop: 6 }}>
      <Label size={14} bold>{[item.agent, item.outcome].filter(Boolean).join("  ·  ")}</Label>
      {!!item.run && <CodeActivity id={item.run} working={item.status === "Working" || item.status === "Needs input"} />}
      {!!item.branch && <View style={{ gap: 6, flexDirection: "row" }}><GitBranch size={16} color={t.dim} />
        <Label size={13} style={{ fontFamily: mono, flex: 1 }}>{item.branch}</Label></View>}
      {!!item.changes && <Label size={14} tone="dim">{item.changes} {item.changes === 1 ? "file" : "files"} changed</Label>}
      {!!item.files?.length && <Label size={13} selectable style={{ fontFamily: mono }}>{item.files.join("\n")}</Label>}
      {!!item.checks?.length && <Label size={14} selectable>{item.checks.join("\n")}</Label>}
      {!!item.chat && <Button title="Open chat" kind="secondary" icon={MessageCircle} onPress={() => open({ screen: "chat", id: item.chat })} />}
    </View>}
  </View>;
}

function Schedules() {
  const { open } = useSession();
  const t = useTheme();
  const { data, error, loading, refresh } = useResource<{ jobs: Job[] }>("schedules", 30000);
  return <>
    <Heading title="Scheduled chats" action={<Round label="Refresh schedules" bare icon={RefreshCw} onPress={refresh} />} />
    <Notice text={error} retry={refresh} />
    {data?.jobs.map(job => <Row key={job.id}
      icon={job.enabled ? <CalendarClock color={t.accent} size={23} /> : <PauseCircle color={t.dim} size={23} />}
      title={job.title} detail={[job.enabled ? (job.next ? "Next " + new Date(job.next).toLocaleString() : job.cron) : "Paused",
        job.garden, job.runs + (job.runs === 1 ? " run" : " runs"), job.last].filter(Boolean).join("  ·  ")}
      onPress={job.chat ? () => open({ screen: "chat", id: job.chat }) : undefined} />)}
    {!data?.jobs.length && !loading && !error && <Empty icon={CalendarClock} title="No scheduled chats"
      detail="Recurring chats you set up on your computer appear here." />}
  </>;
}

export function TasksScreen({ detail = false }: { detail?: boolean }) {
  const { tasks, taskError, refresh, loading, back, client } = useSession();
  const [mode, setMode] = useState("Activity");
  const [extra, setExtra] = useState<Tasks>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const list = [...new Map([...(tasks?.tasks ?? []), ...(extra?.tasks ?? [])].map(item => [item.id, item])).values()];
  const next = extra ? extra.next : tasks?.next;
  async function loadMore() {
    if (next == null || loadingMore) return;
    setError("");
    setLoadingMore(true);
    try {
      const page = await client.get<Tasks>("tasks?offset=" + next);
      setExtra({ ...page, tasks: [...(extra?.tasks ?? []), ...page.tasks] });
    } catch (e) { setError(problem(e)); }
    finally { setLoadingMore(false); }
  }
  return <Page loading={loading || loadingMore}>
    <Top back={detail ? back : undefined} title="Tasks" right={Platform.OS==="web" && <Round bare label="Refresh tasks" icon={RefreshCw} onPress={refresh} />} />
    <Body tabs={!detail} refresh={refresh} refreshing={loading}>
      <Notice text={taskError} retry={refresh} />
      {!!tasks?.questions.length && <>
        <Heading title="Needs your input" />
        {tasks.questions.map(q => <Review key={q.id + (q.run ?? "")} decision={q} />)}
      </>}
      <Segments options={["Activity", "Scheduled"]} selected={mode} onChange={setMode} />
      {mode === "Scheduled" ? <Schedules /> : <>
        {list.map(item => <TaskRow key={item.id} item={item} />)}
        <Notice text={error} />
        {next != null && <Button kind="quiet" title="Earlier tasks" disabled={loadingMore} onPress={loadMore} />}
        {!list.length && tasks && <Empty icon={ListChecks} title="No agent tasks yet"
          detail="Track work from Bread and the coding agent here, including questions and permissions." />}
      </>}
    </Body>
  </Page>;
}
