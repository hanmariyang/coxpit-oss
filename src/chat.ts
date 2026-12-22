// 대화 세션(하네스) — 터미널 없이 claude 를 stream-json 으로 직접 몬다. 폰 앱의 대화 화면이 이것을 쓴다.
//
// 한 대화 = claude 프로세스 하나(필요할 때 띄우고, 오래 쉬면 내린다). 대화의 정본은 claude 자신의
// `~/.claude/projects/<폴더>/<세션>.jsonl` 이다 — 데몬은 메타(제목·폴더·세션 id)만 chats.json 에 둔다.
// 그래서 데몬이 재시작해도 대화는 그대로이고, 같은 세션을 맥에서 `claude --resume <id>` 로 이어 받을 수 있다
// (하네스가 그 세션을 쥐고 있는 동안은 안 된다 → close 로 먼저 내린다).
//
// CLI 제어 메시지(SDK 가 쓰는 것과 같은 stdio 규약, 새 의존성 없음):
//   시작 control_request{subtype:'initialize'} · 권한 control_request{subtype:'can_use_tool'} → control_response
//   중단 control_request{subtype:'interrupt'} · 권한 모드 control_request{subtype:'set_permission_mode'}
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { config } from './config';
import { broadcast } from './hub';
import { db } from './db';
import { agentRuns } from './db/schema';
import { eq } from 'drizzle-orm';
import { runShellOn, shq } from './exec';
import { cleanupRun, ensureRunTmux, getRunTermInfo, getSessionChat, openSessionAt } from './orchestrator';
import { pushNotify, setOpenedLookup } from './push';
import { screenAsk, choiceSteps, currentTab, PAD_KEYS, type QOption, type MenuOption, type ChoiceAnswer, type Step } from './askscreen';

export type ChatState = 'idle' | 'run' | 'ask' | 'error' | 'gone';
export type PermMode = 'default' | 'acceptEdits' | 'auto' | 'plan';
const MODES: PermMode[] = ['default', 'acceptEdits', 'auto', 'plan'];

export interface ChatMeta {
  id: string; title: string; cwd: string; sid: string; model: string; mode: PermMode;
  created: number; updated: number; last: string;
  /** tmux 모드: coxpit 세션(run) 안의 바로 그 claude 에 붙는다. 맥 화면과 폰이 같은 대화를 본다 */
  runId?: number;
  /** 목록 맨 위에 고정(앱의 즐겨찾기) */
  pinned?: boolean;
  /** 목록에서 숨김(지우지 않는다. 앱 「숨긴 세션」에 모인다) */
  hidden?: boolean;
  /** 예약 보내기: 정한 때(ms)에 데몬이 보낸다(앱이 꺼져 있어도) */
  scheduled?: Array<{ id: string; text: string; at: number; blocked?: boolean }>;
  /** 할 일 체크: 할 일 글(정규화) → 체크한 때(ms). 폰 · 맥 앱이 같이 본다 */
  todos?: Record<string, number>;
  /** 알림 없음: 시험용으로 연 대화(데몬 푸시 · 앱 알림 둘 다 건넌다) */
  quiet?: boolean;
  /** 앱이 이 대화를 마지막으로 연 때(ms). doneAt 보다 앞이면 「끝남 · 안 봄」 */
  seen?: number;
  /** 마지막으로 새 답이 끝난 때(ms) */
  doneAt?: number;
}
export interface Turn { role: 'user' | 'assistant'; text: string; tools?: ToolUse[]; ts?: number; /** 마지막 도구 뒤에 쓴 글(= 끝 보고). 알림 · 목록 한 줄에 쓴다 */ final?: string }
export interface ToolUse { name: string; summary: string }
export interface SubAgent {
  id: string; desc: string; started: number; updated: number; current: string; running: boolean; shell?: boolean;
  /** 끝남 표시 없이 30분 넘게 기록 없음(노란 카드) */ slow?: boolean;
  type?: string; /** 이 에이전트를 띄운 에이전트 */ parent?: string; depth?: number;
  /** 맡긴 일(앞 600자) · 최근 단계 3 · 중간에 남긴 말 · 끝 보고(앞 600자) */ prompt?: string; steps?: Array<{ ts: number; text: string }>; note?: string; result?: string;
  /** 끝난 때 · 메인 대화에서 맡긴 때(대화에서 보기) */ ended?: number; turnTs?: number;
}
interface Ask {
  id: string; tool: string; input: unknown; summary: string; ts: number;
  /** approve(허락) · trust(폴더 믿기) · choice(객관식, questions) · menu(번호 메뉴, options) · keys(모르는 화면, screen). 없으면 approve */
  kind?: 'approve' | 'trust' | 'choice' | 'menu' | 'keys';
  /** choice: 지금 화면의 질문 하나. tabs = 질문이 여럿일 때 머리들, tab = 지금 몇 번째(0부터) */
  question?: string; multiSelect?: boolean; choices?: Array<QOption & { checked?: boolean }>; typed?: string;
  tabs?: Array<{ label: string; done: boolean }>; tab?: number; cursor?: number; hasOther?: boolean; preview?: string;
  title?: string; body?: string; options?: MenuOption[]; select?: boolean;
  screen?: string;
}

interface Live {
  proc: ChildProcess | null;
  state: ChatState;
  partial: string;           // 지금 차오르는 답 글
  tools: ToolUse[];          // 이번 턴에 쓴 도구
  current: string;           // 지금 실행 중인 도구 한 줄
  asks: Map<string, Ask>;    // 사용자에게 물어본 권한(control request id 기준)
  started: number;
  idleTimer?: NodeJS.Timeout;
  subs: Set<(e: unknown) => void>;
  reqSeq: number;
  agents?: SubAgent[];       // 이 대화의 claude 가 띄운 서브에이전트(돌고 있는 것 · 막 끝난 것)
  agentsAt?: number;         // 마지막으로 agents 를 보낸 때(잦은 갱신 줄이기)
}

const IDLE_MS = 30 * 60 * 1000;
const storePath = (): string => path.join(path.dirname(path.resolve(process.env.COXPIT_DB || path.join(os.homedir(), '.coxpit', 'coxpit.db'))), 'chats.json');

let metas: ChatMeta[] = load();
const lives = new Map<string, Live>();

function load(): ChatMeta[] {
  try {
    const j = JSON.parse(fs.readFileSync(storePath(), 'utf8')); if (!Array.isArray(j)) return [];
    // 11/02 하루 쓰인 대화별 계정 칸은 걷어 냈다(계정은 기기 단위) — 남은 값이 옛 앱에 꼬리표로 보이지 않게 지운다
    for (const m of j as Record<string, unknown>[]) { delete m.account; delete m.pendingAccount; }
    return j;
  } catch { return []; }
}
// 앱에서 지운 coxpit 세션(run). 맞추기(syncSessions)가 다시 데려오지 않게 기억한다
const dismissPath = (): string => path.join(path.dirname(storePath()), 'chats-dismissed.json');
const dismissed = new Set<number>((() => { try { return JSON.parse(fs.readFileSync(dismissPath(), 'utf8')) as number[]; } catch { return []; } })());
function saveDismissed(): void { try { fs.writeFileSync(dismissPath(), JSON.stringify([...dismissed].slice(-2000))); } catch { /* 다음에 */ } }

let backedUpDay = '';
function save(): void {
  const p = storePath();
  try {
    // 하루 한 번 뒷판(7일): 즐겨찾기 · 할 일 · 예약이 이 한 파일이라 빈 DB 로 데몬이 뜨면(회사 맥 10/30) 다 사라진다
    const day = new Date().toISOString().slice(0, 10);
    if (day !== backedUpDay && fs.existsSync(p)) {
      backedUpDay = day;
      fs.copyFileSync(p, `${p}.bak-${day}`);
      const dir = path.dirname(p), base = path.basename(p) + '.bak-';
      fs.readdirSync(dir).filter((f) => f.startsWith(base)).sort().slice(0, -7).forEach((f) => { try { fs.unlinkSync(path.join(dir, f)); } catch { /* 다음에 */ } });
    }
    fs.writeFileSync(p, JSON.stringify(metas, null, 1));
  } catch (e) { console.warn('[coxpit] chats.json write failed', e); }
}
function live(id: string): Live {
  let l = lives.get(id);
  if (!l) { l = { proc: null, state: 'idle', partial: '', tools: [], current: '', asks: new Map(), started: 0, subs: new Set(), reqSeq: 0 }; lives.set(id, l); }
  return l;
}

/** 도구 입력을 한 줄로(앱의 「명령 n개 실행 · 펼치기」와 권한 카드). 비밀이 섞일 수 있는 긴 값은 자른다. */
function summarize(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? '';
  return String(s).replace(/\s+/g, ' ').slice(0, 300) || name;
}

export function summary(m: ChatMeta) {
  const l = lives.get(m.id);
  // brief: 목록 한 줄 · 알림용 「할 일 n · 링크 m · 첫 문장」
  return { ...m, state: l?.state ?? 'idle', current: l?.current ?? '', asks: l ? [...l.asks.values()] : [], agents: l?.agents ?? [], brief: m.last ? doneBody(m) : '' };
}
/** 「다 봤음」: 끝남 · 안 봄 전부를 본 것으로 */
export function markSeenAll(ids?: string[]): number {
  let n = 0; const now = Date.now();
  for (const m of metas) if (!ids || ids.includes(m.id)) { if ((m.doneAt ?? 0) > (m.seen ?? 0)) { m.seen = now; n++; announce(m.id); } }
  if (n) save();
  return n;
}
setOpenedLookup((chatId, at) => (getChat(chatId)?.seen ?? 0) > at);
export function listChats() {
  return metas.slice().sort((a, b) => b.updated - a.updated).map(summary);
}
export function getChat(id: string): ChatMeta | undefined { return metas.find((m) => m.id === id); }

function emit(id: string, e: Record<string, unknown>): void {
  const l = lives.get(id);
  if (l) for (const f of l.subs) { try { f(e); } catch { /* 끊긴 구독 */ } }
}
// 같은 내용이면 다시 보내지 않는다(폴링마다 announce 가 가서 웹 콕핏이 1.4초마다 fleet 를 다시 받았다, 분당 42)
const lastAnnounced = new Map<string, string>();
function announce(id: string): void {
  const m = getChat(id); if (!m) return;
  const s = summary(m); const j = JSON.stringify(s);
  if (lastAnnounced.get(id) === j) return;
  lastAnnounced.set(id, j);
  broadcast({ type: 'chat', chat: s });
}
function setState(id: string, s: ChatState): void {
  const l = live(id); if (l.state === s) return;
  const prev = l.state;
  l.state = s; emit(id, { t: 'state', state: s, current: l.current }); announce(id);
  onStateChange(id, prev, s);
}
function touch(id: string, last?: string): void {
  const m = getChat(id); if (!m) return;
  m.updated = Date.now(); if (last != null) m.last = last.replace(/\s+/g, ' ').slice(0, 200);
  save();
}

export function subscribe(id: string, f: (e: unknown) => void): () => void {
  const l = live(id); l.subs.add(f);
  if (getChat(id)?.runId) ensurePolling(id);
  return () => l.subs.delete(f);
}

export function createChat(input: { cwd: string; title?: string; model?: string; mode?: string; resume?: string; create?: boolean }): ChatMeta {
  const cwd = path.resolve(input.cwd.replace(/^~(?=$|\/)/, os.homedir()));
  // 새 프로젝트: 없는 폴더면 만들고 git 저장소로(홈 아래만). 있는 폴더는 건드리지 않는다
  if (input.create && !fs.existsSync(cwd)) {
    if (!cwd.startsWith(os.homedir() + path.sep)) throw new Error('new folders go under your home folder');
    fs.mkdirSync(cwd, { recursive: true });
    try { execFileSync('git', ['init', '-q', '-b', 'main'], { cwd, timeout: 10000 }); } catch { /* git 없음: 빈 폴더로 시작 */ }
  }
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`folder not found: ${cwd}`);
  let sid = (input.resume ?? '').trim();
  if (sid && !/^[0-9a-f-]{36}$/i.test(sid)) throw new Error('bad session id');
  // coxpit 이 붙여 둔 번호가 실제로 안 쓰였으면(셸이 PATH 를 덮어 shim 을 건너뜀) 그 폴더의 가장 최근 대화로
  if (sid && !findTranscript(sid)) sid = latestInFolder(cwd) ?? '';
  const m: ChatMeta = {
    id: randomUUID().slice(0, 8), title: (input.title ?? '').trim() || path.basename(cwd),
    cwd, sid, model: (input.model ?? '').trim(), mode: MODES.includes(input.mode as PermMode) ? input.mode as PermMode : 'auto',
    created: Date.now(), updated: Date.now(), last: '',
  };
  metas.push(m); save(); announce(m.id);
  return m;
}

export function updateChat(id: string, patch: { title?: string; mode?: string; model?: string; pinned?: unknown; hidden?: unknown; quiet?: unknown; seen?: unknown }): ChatMeta {
  const m = getChat(id); if (!m) throw new Error('not found');
  if (patch.seen != null) { if (patch.seen === true || patch.seen === 'true') m.seen = Date.now(); }
  if (patch.title != null) m.title = String(patch.title).trim().slice(0, 80) || m.title;
  if (patch.pinned != null) { if (patch.pinned === true || patch.pinned === 'true') m.pinned = true; else delete m.pinned; }
  if (patch.hidden != null) { if (patch.hidden === true || patch.hidden === 'true') m.hidden = true; else delete m.hidden; }
  if (patch.quiet != null) { if (patch.quiet === true || patch.quiet === 'true') m.quiet = true; else delete m.quiet; }
  if (patch.model != null) m.model = patch.model.trim();
  if (patch.mode != null && MODES.includes(patch.mode as PermMode)) {
    m.mode = patch.mode as PermMode;
    const l = lives.get(id);
    if (l?.proc) control(id, { subtype: 'set_permission_mode', mode: m.mode });
  }
  save(); announce(id);
  return m;
}

/** 할 일 체크 하나. 글이 같으면 같은 할 일로 본다(답이 다시 그려져도 체크가 남게) */
export function todoKey(text: string): string { return text.replace(/\s+/g, ' ').trim().slice(0, 200); }
export function setTodo(id: string, text: string, done: boolean): ChatMeta {
  const m = getChat(id); if (!m) throw new Error('not found');
  const k = todoKey(text); if (!k) throw new Error('text required');
  const t = { ...(m.todos ?? {}) };
  if (done) t[k] = Date.now(); else delete t[k];
  const keys = Object.keys(t);
  if (keys.length > 300) for (const x of keys.sort((a, b) => t[a]! - t[b]!).slice(0, keys.length - 300)) delete t[x];
  m.todos = t; save(); emit(id, { t: 'todos', todos: t }); announce(id);
  return m;
}

/** 대화 기록 — claude 의 jsonl 이 정본. 세션이 아직 없으면 빈 목록. */
type Row = { type?: string; uuid?: string; parentUuid?: string | null; logicalParentUuid?: string | null; timestamp?: string; isMeta?: boolean; isCompactSummary?: boolean; isSidechain?: boolean; message?: { content?: unknown } };

/**
 * 대본 줄을 가볍게: 대화 · 상태에 쓰는 칸만 남긴다. 도구 결과 본문 · 그림 · 긴 입력은 버린다.
 * 대본은 그림 · 도구 결과로 세션마다 7~20MB 가 된다. 예전엔 꼬리 4MB 만 읽어서 세션을 열면 최근 몇 턴만 보였다(10/30 오너).
 */
function slimRow(j: Record<string, any>): Record<string, any> {
  const o: Record<string, any> = {};
  for (const k of ['type', 'subtype', 'uuid', 'parentUuid', 'logicalParentUuid', 'timestamp', 'isMeta', 'isCompactSummary', 'isSidechain']) if (j[k] !== undefined) o[k] = j[k];
  if (typeof j.content === 'string' && j.content.includes('<task-notification>')) o.content = j.content;
  if (j.attachment && typeof j.attachment === 'object') o.attachment = { type: j.attachment.type, taskId: j.attachment.taskId, status: j.attachment.status };
  const c = j.message?.content;
  if (typeof c === 'string') o.message = { content: c.length > 20000 ? c.slice(0, 20000) : c };
  else if (Array.isArray(c)) {
    const cut = (v: unknown): unknown => typeof v === 'string' ? (v.length > 400 ? v.slice(0, 400) : v)
      : v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, cut(x)])) : v;
    o.message = { stop_reason: j.message.stop_reason, content: c.map((b: any) =>
      b?.type === 'text' ? { type: 'text', text: b.text }
      : b?.type === 'tool_use' ? { type: 'tool_use', id: b.id, name: b.name, input: cut(b.input) }
      : b?.type === 'tool_result' ? { type: 'tool_result', tool_use_id: b.tool_use_id }
      : { type: b?.type }) };
  }
  return o;
}

/** 대본 줄 캐시: 처음엔 파일 전체를 가볍게 읽고, 그 뒤로는 자란 만큼만 붙인다 */
const rowCache = new Map<string, { size: number; rows: unknown[]; rest: string }>();
function transcriptRows(f: string): unknown[] {
  let size = 0;
  try { size = fs.statSync(f).size; } catch { return []; }
  let c = rowCache.get(f);
  if (!c || size < c.size) {
    // 처음(또는 줄어듦): 전체. 아주 큰 것(60MB 넘음)만 꼬리
    const start = Math.max(0, size - 60_000_000);
    c = { size: start, rows: [], rest: '' };
    rowCache.set(f, c);
    if (start > 0) c.rest = '\u0000';   // 첫 줄은 잘렸을 수 있다 → 버린다
  }
  if (size > c.size) {
    const fd = fs.openSync(f, 'r');
    try {
      const buf = Buffer.alloc(size - c.size);
      fs.readSync(fd, buf, 0, buf.length, c.size);
      const text = (c.rest === '\u0000' ? '' : c.rest) + buf.toString('utf8');
      const parts = text.split('\n');
      const dropFirst = c.rest === '\u0000';
      c.rest = parts.pop() ?? '';
      for (const [i, line] of parts.entries()) {
        if (dropFirst && i === 0) continue;
        if (!line.trim()) continue;
        try { c.rows.push(slimRow(JSON.parse(line))); } catch { /* 깨진 줄 */ }
      }
      if (c.rows.length > 60000) c.rows = c.rows.slice(-50000);
      c.size = size;
    } finally { fs.closeSync(fd); }
  }
  return c.rows;
}

export function readTurns(m: ChatMeta, max = 300, hint?: string[]): Turn[] {
  if (!m.sid) return [];
  const f = findTranscript(m.sid); if (!f) return [];
  const rows = transcriptRows(f) as Row[];
  // 대본은 가지를 칠 수 있다(같은 대화를 두 곳에서 이어 쓰면). 마지막 줄에서 parentUuid 를 거슬러
  // 지금 이어지는 갈래만 남긴다 — 맥 화면의 claude 가 보는 것과 같게.
  const byId = new Map(rows.filter((r) => r.uuid).map((r) => [r.uuid!, r]));
  const flat = (r: Row): string => { const c = r.message?.content; return (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b as { text?: string })?.text ?? '').join(' ') : '').replace(/\s+/g, ' '); };
  // 맥 화면에 떠 있는 답 글귀가 있으면 그 줄이 지금 갈래의 끝이다(같은 파일에 다른 갈래가 더 나중에 쓰였어도)
  // 화면은 마크다운을 그려서 보인다(**굵게** · `코드` · # 머리). 글귀를 맞출 때는 양쪽 다 그 표시를 뺀다
  const plain = (x: string) => x.replace(/[*`#_>|~\[\]]/g, '').replace(/\s+/g, ' ').trim();
  const newest = [...rows].reverse().find((r) => (r.type === 'user' || r.type === 'assistant') && r.uuid && !r.isSidechain);
  let last: Row | undefined;
  for (const h of hint ?? []) {
    const ph = plain(h); if (ph.length < 8) continue;
    last = [...rows].reverse().find((r) => r.type === 'assistant' && r.uuid && plain(flat(r)).includes(ph));
    if (last) break;   // 화면의 마지막 답이 끝. 그 뒤에 남이 덧붙인 줄은 이 claude 가 모른다
  }
  // 화면 글귀로 찾은 줄이 가장 새 줄의 조상이면 같은 갈래다 → 가장 새 줄까지 보인다.
  // (끝 보고 첫 줄이 화면과 안 맞으면 중간 안내에서 끊겨 마지막 답이 안 왔다. 다시 보내야 왔다 11/01 오너)
  if (last && newest && last !== newest) {
    let cur: Row | undefined = newest; const seen = new Set<string>();
    while (cur && cur.uuid && !seen.has(cur.uuid)) {
      if (cur.uuid === last.uuid) { last = newest; break; }
      seen.add(cur.uuid);
      const up: string | null | undefined = cur.parentUuid ?? cur.logicalParentUuid;
      cur = up ? byId.get(up) : undefined;
    }
  }
  last ??= newest;
  let chain: Row[] = rows;
  if (last) {
    const keep: Row[] = []; let cur: Row | undefined = last; const seen = new Set<string>();
    // 맥락 압축 경계는 parentUuid 가 비고 logicalParentUuid 로 앞 대화를 가리킨다 → 그걸 따라 앞 대화까지 잇는다
    while (cur && cur.uuid && !seen.has(cur.uuid)) {
      seen.add(cur.uuid); keep.push(cur);
      const up: string | null | undefined = cur.parentUuid ?? cur.logicalParentUuid;
      cur = up ? byId.get(up) : undefined;
    }
    if (keep.length > 1) chain = keep.reverse();
  }
  const turns: Turn[] = [];
  for (const j of chain) {
    const ts = j.timestamp ? Date.parse(j.timestamp) : undefined;
    const c = j.message?.content;
    // 맥락이 차서 claude 가 스스로 쓴 요약은 사람의 말이 아니다 — 보이지 않는다
    if (j.type === 'user' && !j.isMeta && !j.isCompactSummary) {
      const raw = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n') : '';
      // 여러 줄 붙여넣기는 claude 가 <pasted_content id="…"> 로 감싸 적는다 — 껍데기를 벗겨 보낸 말 그대로
      const text = raw.replace(/<pasted_content id="[^"]*">\n?([\s\S]*?)\n?<\/pasted_content id="[^"]*">/g, '$1').trim();
      if (text && !text.startsWith('<')) turns.push({ role: 'user', text, ts });
    } else if (j.type === 'assistant' && Array.isArray(c)) {
      const text = c.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n');
      const tools = c.filter((b) => b?.type === 'tool_use').map((b) => ({ name: b.name, summary: summarize(b.name, b.input) }));
      const prev = turns[turns.length - 1];
      // 한 답이 여러 줄(도구 → 글 → 도구)로 나뉘어 적히므로, 사람이 말하기 전까지는 하나로 묶는다
      if (prev && prev.role === 'assistant') {
        if (text.trim()) {
          prev.text = prev.text ? prev.text + '\n\n' + text : text;
          prev.final = prev.final ? prev.final + '\n\n' + text : text;
        }
        if (tools.length) { prev.tools = [...(prev.tools ?? []), ...tools]; prev.final = ''; }   // 도구를 또 쓰면 앞 글은 중간 안내였다
        if (ts) prev.ts = ts;
      } else if (text.trim() || tools.length) turns.push({ role: 'assistant', text, tools, ts, final: tools.length ? '' : text });
    }
  }
  return turns.slice(-max);
}

/** 대화 속 찾기: 대화마다 최근 300턴(대본 꼬리)에서 글귀를 찾는다. 대화당 앞 3개, 전체 60개까지 */
export function searchChats(q: string): Array<{ id: string; title: string; hits: Array<{ ts?: number; role: string; snippet: string }> }> {
  const needle = q.trim().toLowerCase(); if (needle.length < 2) return [];
  const out: Array<{ id: string; title: string; hits: Array<{ ts?: number; role: string; snippet: string }> }> = [];
  let total = 0;
  const order = [...metas].sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
  for (const m of order) {
    if (total >= 60) break;
    let turns: Turn[] = [];
    try { turns = readTurns(m, 300, m.runId ? tmuxHint.get(m.id) : undefined); } catch { continue; }
    const hits: Array<{ ts?: number; role: string; snippet: string }> = [];
    for (let i = turns.length - 1; i >= 0 && hits.length < 3; i--) {
      const t = turns[i]!; const flat = t.text.replace(/\s+/g, ' ');
      const at = flat.toLowerCase().indexOf(needle); if (at < 0) continue;
      const from = Math.max(0, at - 40);
      hits.push({ ts: t.ts, role: t.role, snippet: (from > 0 ? '…' : '') + flat.slice(from, at + needle.length + 80) });
    }
    if (hits.length) { out.push({ id: m.id, title: m.title, hits }); total += hits.length; }
  }
  return out;
}

/** 이 맥의 최근 claude 대화(앱 밖 터미널에서 쓴 것 포함). 앱에서 골라 coxpit 터미널로 잇는다(--resume) */
export function recentClaude(limit = 30): Array<{ sid: string; cwd: string; title: string; updated: number; live: boolean }> {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const known = new Set(metas.map((m) => m.sid));
  const files: Array<{ f: string; sid: string; t: number }> = [];
  try {
    for (const d of fs.readdirSync(root)) {
      let names: string[] = [];
      try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        const f = path.join(root, d, n);
        try { files.push({ f, sid: n.slice(0, -6), t: fs.statSync(f).mtimeMs }); } catch { /* 사라짐 */ }
      }
    }
  } catch { return []; }
  const out: Array<{ sid: string; cwd: string; title: string; updated: number; live: boolean }> = [];
  for (const x of files.sort((a, b) => b.t - a.t)) {
    if (out.length >= limit) break;
    if (known.has(x.sid)) continue;
    // 머리 64KB 에서 폴더와 첫 말을 읽는다
    let cwd = '', title = '', headless = false;
    try {
      const fd = fs.openSync(x.f, 'r'); const buf = Buffer.alloc(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
      for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
        let r: Row & { cwd?: string; summary?: string; entrypoint?: string };
        try { r = JSON.parse(line); } catch { continue; }
        if (r.entrypoint === 'sdk-cli' || r.entrypoint === 'sdk-ts' || r.entrypoint === 'sdk-py') { headless = true; break; }   // claude -p 같은 자동 작업
        if (!cwd && r.cwd) cwd = r.cwd;
        if (r.type === 'summary' && r.summary && !title) title = r.summary;
        if (!title && r.type === 'user' && !r.isMeta) {
          const c = r.message?.content;
          const t = (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join(' ') : '').trim();
          if (t && !t.startsWith('<')) title = t.replace(/\s+/g, ' ').slice(0, 80);
        }
        if (cwd && title) break;
      }
    } catch { continue; }
    if (!cwd || headless) continue;
    out.push({ sid: x.sid, cwd, title: title || path.basename(cwd), updated: x.t, live: Date.now() - x.t < 120_000 });
  }
  return out;
}

/** claude 가 폴더별 대화를 두는 자리: 경로의 영숫자 아닌 글자를 '-' 로 */
function projectDir(cwd: string): string {
  return path.join(os.homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
}
function latestInFolder(cwd: string): string | null {
  try {
    const d = projectDir(cwd);
    const files = fs.readdirSync(d).filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f, t: fs.statSync(path.join(d, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    return files[0] ? files[0].f.replace(/\.jsonl$/, '') : null;
  } catch { return null; }
}

const pathCache = new Map<string, string>();
function findTranscript(sid: string): string | null {
  const hit = pathCache.get(sid);
  if (hit && fs.existsSync(hit)) return hit;
  const f = findTranscriptSlow(sid);
  if (f) pathCache.set(sid, f);
  return f;
}
function findTranscriptSlow(sid: string): string | null {
  const root = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, `${sid}.jsonl`);
      if (fs.existsSync(f)) return f;
    }
  } catch { /* 없음 */ }
  return null;
}

/** 바뀐 데부터 보낼 때 그 앞의 마지막 답부터 다시 보낸다.
 *  폰이 잠든 사이 끝난 답을 못 받으면, 다음 말이 오갈 때 「그 뒤만」 받아 앞 답이 「도구 1번」으로 영영 남았다(11/18 오너). */
export function backToAnswer(turns: Turn[], from: number): number {
  let i = Math.min(from, turns.length);
  while (i > 0 && turns[i - 1]!.role !== 'assistant') i--;
  return i > 0 ? i - 1 : 0;
}

export function chatDetail(id: string) {
  const m = getChat(id); if (!m) return null;
  const tst = tmuxState.get(id);
  const l = lives.get(id);
  const turns = readTurns(m, 300, m.runId ? tmuxHint.get(id) : undefined);
  return { chat: summary(m), turns, partial: (m.runId ? tst?.live : l?.partial) ?? '', tools: l?.tools ?? [] };
}

function write(id: string, obj: unknown): boolean {
  const p = lives.get(id)?.proc;
  if (!p || !p.stdin || p.stdin.destroyed) return false;
  p.stdin.write(JSON.stringify(obj) + '\n'); return true;
}
function control(id: string, request: Record<string, unknown>): boolean {
  const l = live(id);
  return write(id, { type: 'control_request', request_id: `cx${++l.reqSeq}`, request });
}

function start(m: ChatMeta): Live {
  const l = live(m.id);
  if (l.proc) return l;
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', m.mode];
  if (m.model) args.push('--model', m.model);
  if (m.sid) args.push('--resume', m.sid);
  const bin = config.agent.bin || 'claude';
  const p = spawn(bin, args, { cwd: m.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, COXPIT_CHAT: m.id } });
  l.proc = p; l.started = Date.now();
  let err = '';
  p.stderr?.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-2000); });
  p.on('error', (e) => { emit(m.id, { t: 'error', message: String(e) }); setState(m.id, 'error'); });
  p.on('exit', (code) => {
    l.proc = null; l.asks.clear(); l.current = '';
    if (l.state === 'run' || l.state === 'ask') {
      emit(m.id, { t: 'error', message: `claude exited (${code})${err ? ': ' + err.trim().split('\n').pop() : ''}` });
      setState(m.id, 'error');
    }
  });
  control(m.id, { subtype: 'initialize', hooks: null });
  const rl = readline.createInterface({ input: p.stdout! });
  rl.on('line', (line) => { try { onMessage(m.id, JSON.parse(line)); } catch { /* 줄이 아님 */ } });
  return l;
}

function onMessage(id: string, msg: Record<string, any>): void {
  const m = getChat(id); if (!m) return;
  const l = live(id);
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init' && msg.session_id && m.sid !== msg.session_id) { m.sid = msg.session_id; save(); }
      break;
    case 'stream_event': {
      const ev = msg.event;
      if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        l.partial += ev.delta.text; emit(id, { t: 'delta', text: ev.delta.text });
      }
      break;
    }
    case 'assistant':
      for (const b of msg.message?.content ?? []) {
        if (b.type === 'tool_use') {
          const t = { name: b.name, summary: summarize(b.name, b.input) };
          l.tools.push(t); l.current = `${t.name} · ${t.summary}`;
          emit(id, { t: 'tool', tool: t });
        } else if (b.type === 'text' && b.text) {
          // 조각을 놓쳤어도 글 블록 하나가 끝나면 그것으로 맞춘다
          if (!l.partial.endsWith(b.text)) { l.partial = l.partial ? l.partial + '\n\n' + b.text : b.text; emit(id, { t: 'text', text: l.partial }); }
          else l.partial += '\n\n';
        }
      }
      break;
    case 'control_request':
      if (msg.request?.subtype === 'can_use_tool') {
        const r = msg.request;
        const a: Ask = { id: msg.request_id, tool: r.tool_name, input: r.input, summary: summarize(r.tool_name, r.input), ts: Date.now() };
        l.asks.set(a.id, a); emit(id, { t: 'ask', ask: a }); setState(id, 'ask');
      }
      break;
    case 'result': {
      const text = l.partial.trim();
      if (String(msg.subtype ?? '').startsWith('error') && !text && !l.tools.length) {
        const why = Array.isArray(msg.errors) && msg.errors.length ? msg.errors.join(' ') : '';
        emit(id, { t: 'error', message: why || (m.sid ? 'Could not continue this conversation. The session may be open in a terminal, or it no longer exists.' : 'claude stopped before answering.') });
      }
      l.partial = ''; l.tools = []; l.current = ''; l.asks.clear();
      touch(id, typeof msg.result === 'string' && msg.result.trim() ? msg.result : text);
      emit(id, { t: 'result', subtype: msg.subtype, ms: msg.duration_ms, cost: msg.total_cost_usd });
      setState(id, 'idle');
      clearTimeout(l.idleTimer);
      l.idleTimer = setTimeout(() => closeChat(id), IDLE_MS);
      break;
    }
  }
}

export function sendChat(id: string, text: string): void {
  const m = getChat(id); if (!m) throw new Error('not found');
  const t = text.trim(); if (!t) throw new Error('empty');
  const l = start(m);
  clearTimeout(l.idleTimer);
  if (l.state !== 'run' && l.state !== 'ask') { l.partial = ''; l.tools = []; }
  write(id, { type: 'user', message: { role: 'user', content: t }, parent_tool_use_id: null, session_id: '' });
  emit(id, { t: 'user', text: t, ts: Date.now() });
  touch(id, t);
  setState(id, 'run');
}

export function answerAsk(id: string, askId: string, allow: boolean, note?: string): boolean {
  const l = lives.get(id); const a = l?.asks.get(askId);
  if (!l || !a) return false;
  l.asks.delete(askId);
  const response = allow ? { behavior: 'allow', updatedInput: a.input } : { behavior: 'deny', message: note?.trim() || 'The user denied this from the coxpit app.' };
  write(id, { type: 'control_response', response: { subtype: 'success', request_id: askId, response } });
  emit(id, { t: 'answered', id: askId, allow });
  setState(id, l.asks.size ? 'ask' : 'run');
  return true;
}

export function interruptChat(id: string): boolean {
  const l = lives.get(id); if (!l?.proc) return false;
  return control(id, { subtype: 'interrupt' });
}

/** 하네스를 내린다(맥에서 `claude --resume` 으로 이어 받기 전에). 대화는 jsonl 에 그대로 남는다. */
export function closeChat(id: string): void {
  const l = lives.get(id); if (!l) return;
  clearTimeout(l.idleTimer);
  if (l.proc) { try { l.proc.stdin?.end(); l.proc.kill('SIGTERM'); } catch { /* 이미 끝 */ } }
  l.proc = null; l.asks.clear(); l.current = '';
  setState(id, 'idle');
}

/** 앱의 「세션 지우기」: 목록에서 빼고 다시 안 데려온다. 폴더에서 연 세션(가지 없음)은 그 터미널도 닫는다
 *  (claude 대화 기록은 맥에 남아 「최근 클로드 대화 이어 열기」로 다시 열 수 있다). 격리 작업 폴더(가지 있음)의 run 은
 *  목록에서만 뺀다 — 그 폴더를 지우는 건 맥 coxpit 화면의 몫이다 */
const UNDO_MS = 30000;
const undoable = new Map<string, { meta: ChatMeta; timer: NodeJS.Timeout }>();
export async function deleteChat(id: string): Promise<boolean> {
  const m = getChat(id); if (!m) return false;
  if (m.runId) {
    dismissed.add(m.runId); saveDismissed();
    // 터미널은 30초 뒤에 닫는다: 그 안에 「되돌리기」(restoreChat) 가 오면 그대로 둔다(제목만 보고 지웠다가 쓰던 세션을 죽인 적 있다)
    const runId = m.runId;
    undoable.set(id, { meta: { ...m }, timer: setTimeout(() => {
      undoable.delete(id);
      void (async () => {
        try {
          const r = (await db.select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1))[0];
          if (r && !r.branch) await cleanupRun(runId);
        } catch { /* 터미널 정리는 덤 */ }
      })();
    }, UNDO_MS) });
  }
  return removeChat(id);
}
/** 지운 지 30초 안이면 되돌린다(목록에 다시, 터미널 그대로) */
export function restoreChat(id: string): ChatMeta | null {
  const u = undoable.get(id); if (!u) return null;
  clearTimeout(u.timer); undoable.delete(id);
  if (u.meta.runId && dismissed.delete(u.meta.runId)) saveDismissed();
  if (!metas.find((x) => x.id === id)) { metas.push(u.meta); save(); }
  announce(id); ensurePolling(id);
  return u.meta;
}

export function removeChat(id: string): boolean {
  closeChat(id); lives.delete(id);
  const m = getChat(id);
  const n = metas.length; metas = metas.filter((x) => x.id !== id); save();
  // 캐시도 같이 비운다(없으면 대본 줄 캐시 · 에이전트 색인이 데몬이 사는 동안 쌓였다)
  lastAnnounced.delete(id); tmuxHint.delete(id); tmuxState.delete(id); recentCids.delete(id); notifiedDone.delete(id); finishTimers.delete(id); lastFinal.delete(id);
  const f = m?.sid ? pathCache.get(m.sid) : undefined;
  if (m?.sid) pathCache.delete(m.sid);
  if (f) { rowCache.delete(f); endIdx.delete(f); for (const k of [...agentCur.keys()]) if (k.startsWith(path.dirname(f))) agentCur.delete(k); }
  if (metas.length !== n) broadcast({ type: 'chat-removed', id });
  return metas.length !== n;
}

export function shutdownChats(): void { for (const id of lives.keys()) closeChat(id); }


// ───────────────────────── tmux 모드 ─────────────────────────
// 폰에서 보낸 말을 coxpit 세션(tmux) 안의 claude 에 그대로 쳐 넣고, 그 claude 가 쓰는 대본을 읽어 앱에 보낸다.
// claude 는 하나뿐이라 맥 화면과 폰이 같은 대화를 실시간으로 본다. 상태(작업 중 · 물어봄)는 화면을 읽어 판단한다.

/** 화면에 보이는 claude 답 줄(⏺ …) 몇 개 — 대본에서 지금 갈래를 고르는 손잡이 */
function screenHints(screen: string): string[] {
  return screen.split('\n').filter((l) => /^\s*⏺\s+\S/.test(l)).map((l) => l.replace(/^\s*⏺\s+/, '').replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 12 && !/^(Bash|Read|Edit|Write|Update|Search|Grep|Glob)\(/.test(l)).slice(-3).reverse().map((l) => l.slice(0, 40));
}
const tmuxHint = new Map<string, string[]>();
const tmuxState = new Map<string, { screen: string; mtime: number; ask?: Ask; polling?: boolean; fails?: number; cur?: string; live?: string; sent?: Turn[] }>();
const recentCids = new Map<string, string[]>();   // 같은 말이 두 번 쳐지지 않게(앱이 다시 보낼 때)
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', '-zsh', '-bash', 'login']);

// run → tmux 세션 이름은 안 바뀐다 → 1분 캐시(폴링마다 DB 쿼리 열 번이 나갔다)
const termInfoCache = new Map<number, { at: number; info: Awaited<ReturnType<typeof getRunTermInfo>> }>();
async function runTerm(runId: number) {
  const c = termInfoCache.get(runId);
  if (c && Date.now() - c.at < 60000) return c.info;
  const info = await getRunTermInfo(runId);
  termInfoCache.set(runId, { at: Date.now(), info });
  return info;
}
async function paneInfo(runId: number) {
  const info = await runTerm(runId);
  if (!info) return null;
  const t = shq(info.session);
  const r = await runShellOn(info.machine,
    `tmux display -p -t ${t} '#{pane_current_command}' 2>/dev/null; echo ---; tmux capture-pane -p -J -t ${t} 2>/dev/null`, 8000);
  if (!r.ok) return null;
  const [cmd, ...rest] = r.stdout.split('\n---\n');
  return { info, cmd: (cmd ?? '').trim(), screen: rest.join('\n---\n') };
}

function hashOf(s: string): string { return createHash('sha1').update(s).digest('hex').slice(0, 16); }
function tailOf(screen: string, n = 20): string { return screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).slice(-n).join('\n'); }

/** 화면으로 상태를 본다: 승인 질문 → ask, 「esc to interrupt」 → run, 그 밖 → idle */
function classify(screen: string): { state: ChatState; ask?: Ask; current: string } {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const tail = lines.slice(-25).join('\n');
  // 처음 여는 폴더: 「이 폴더를 믿을까요?」
  if (/trust this folder|Do you trust the files/i.test(tail) && /Enter to confirm/i.test(tail)) {
    return { state: 'ask', ask: { id: 'tmux-trust', kind: 'trust', tool: 'Trust', input: null, summary: 'Open Claude Code in this folder? It will be able to read, edit and run files here.', ts: Date.now() }, current: 'trust this folder?' };
  }
  const q = /Do you want to [^\n?]{0,80}\?/i.exec(tail);
  if (q && /(^|\n)[^\S\n]*[❯>]?[^\S\n]*1\.[^\S\n]+Yes\b/.test(tail)) {
    // 질문 위의 명령 상자(테두리 안 글)를 요약으로
    const before = tail.slice(0, q.index).split('\n').slice(-8)
      .map((l) => l.replace(/^[\s│╭╰─╮╯]+|[\s│╭╰─╮╯]+$/g, '')).filter((l) => l && !/^─+$/.test(l));
    const summary = (before.join('\n') + '\n' + q[0]).trim().slice(-600);
    const id = 'tmux-' + Buffer.from(summary).toString('base64').slice(0, 24);
    return { state: 'ask', ask: { id, kind: 'approve', tool: 'Terminal', input: null, summary, ts: Date.now() }, current: q[0] };
  }
  // 객관식 · 번호 메뉴(계획 승인 등) · 모르는 질문(비상구)
  const sa = screenAsk(screen, !!blockingPrompt(screen));
  if (sa?.kind === 'choice') {
    const id = 'q-' + hashOf(sa.question + '|' + sa.options.map((o) => o.label).join('|'));
    return { state: 'ask', ask: { id, kind: 'choice', tool: 'Question', input: null, summary: sa.question, ts: Date.now(),
      question: sa.question, multiSelect: sa.multiSelect, choices: sa.options, typed: sa.typed, tabs: sa.tabs, tab: 0, cursor: sa.cursor, hasOther: sa.hasOther, preview: sa.preview }, current: sa.question };
  }
  if (sa?.kind === 'menu') {
    const id = 'menu-' + hashOf(sa.title + '|' + sa.options.map((o) => o.label).join('|') + '|' + sa.body);
    return { state: 'ask', ask: { id, kind: 'menu', tool: 'Menu', input: null, summary: sa.title || sa.options.map((o) => o.label).join(' · '), ts: Date.now(), title: sa.title, body: sa.body, options: sa.options, select: sa.select, cursor: sa.cursor }, current: sa.title };
  }
  if (sa?.kind === 'keys') {
    return { state: 'ask', ask: { id: 'keys-' + hashOf(sa.screen), kind: 'keys', tool: 'Keys', input: null, summary: '터미널에서 입력을 기다려요', ts: Date.now(), screen: sa.screen }, current: 'waiting for input' };
  }
  if (/esc to interrupt/i.test(tail)) {
    // 지금 실행 중인 도구(⏺ Bash(…)) 가 있으면 그것, 없으면 스피너 글귀(「Beaming…」)
    const recent = lines.slice(-30);
    const tool = [...recent].reverse().find((l) => /^\s*⏺\s+[A-Z][A-Za-z]+\(/.test(l));
    const spin = [...recent].reverse().find((l) => /^\s*[✻✶✳✢·*]\s/.test(l) && /…/.test(l));
    const cur = tool ? tool.replace(/^\s*⏺\s+/, '') : (spin ?? '').replace(/^\s*[✻✶✳✢·*]\s+/, '').replace(/\s*\(.*$/, '');
    return { state: 'run', current: cur.slice(0, 160) };
  }
  return { state: 'idle', current: '' };
}

/** claude 가 프로세스마다 남기는 ~/.claude/sessions/<pid>.json — tmux 세션 이름과 지금 대화 번호 · 상태가 들어 있다 */
let sessCache: { at: number; list: Array<{ pid?: string | number; sessionId?: string; tmux?: string; status?: string; updatedAt?: string | number }> } = { at: 0, list: [] };
function claudeSessions() {
  if (Date.now() - sessCache.at < 1500) return sessCache.list;
  const dir = path.join(os.homedir(), '.claude', 'sessions');
  const list: typeof sessCache.list = [];
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try { list.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* 쓰는 중 */ }
    }
  } catch { /* 폴더 없음 */ }
  sessCache = { at: Date.now(), list };
  return list;
}
function liveClaudeFor(session: string): { sid: string; status: string } | null {
  let best: { sid: string; status: string; at: number } | null = null;
  for (const j of claudeSessions()) {
    if (!j.sessionId || !String(j.tmux ?? '').startsWith(session + ':')) continue;
    try { process.kill(Number(j.pid), 0); } catch { continue; }   // 끝난 프로세스의 남은 파일
    const at = Number(j.updatedAt) || 0;
    if (!best || at > best.at) best = { sid: j.sessionId, status: String(j.status ?? ''), at };
  }
  return best;
}

async function tmuxSid(m: ChatMeta): Promise<string> {
  const info = await runTerm(m.runId!);
  const lc = info ? liveClaudeFor(info.session) : null;
  if (lc && findTranscript(lc.sid)) {
    if (lc.sid !== m.sid) { m.sid = lc.sid; m.last = ''; const st = tmuxState.get(m.id); if (st) st.mtime = 0; save(); }
    return lc.sid;
  }
  const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, m.runId!)).limit(1);
  let sid = rr[0]?.claudeSessionId ?? '';
  if (!sid || !findTranscript(sid)) {
    await getSessionChat(m.runId!, 1);   // 화면으로 실제 대본을 찾아 run 에 적어 둔다
    const r2 = await db.select().from(agentRuns).where(eq(agentRuns.id, m.runId!)).limit(1);
    sid = r2[0]?.claudeSessionId ?? '';
    if (!sid || !findTranscript(sid)) {
      // 폴더의 최신 대본은 그 폴더를 쓰는 세션이 하나뿐일 때만 믿는다(홈 폴더 세션들이 서로의 대화를 집었다)
      const dir = rr[0]?.worktreePath || m.cwd;
      const sharers = metas.filter((x) => x.runId && x.cwd === dir).length;
      sid = sharers <= 1 ? (latestInFolder(dir) ?? '') : '';
    }
  }
  if (sid !== m.sid) { m.sid = sid; m.last = ''; const st = tmuxState.get(m.id); if (st) st.mtime = 0; save(); }
  return sid;
}

// ── 알림: 끝남 · 물어봄 → 폰 푸시(push.ts). 앱이 켜져 있으면 앱이 직접 띄우고 이건 앱이 화면에 안 보인다 ──
const finishTimers = new Map<string, NodeJS.Timeout>();
const notifiedDone = new Map<string, string>();   // 대화 → 마지막으로 「끝남」 알린 답(같은 답은 다시 안 알린다)
const TERMINAL_MS = 3 * 60 * 1000;
/** 그 세션의 터미널 앞에 사람이 있나: tmux 에 붙은 클라이언트의 마지막 손길이 3분 안(맥에서 /model 치는 동안 폰이 「물어봄」을 울렸다, 11/02) */
async function terminalBusy(m: ChatMeta): Promise<boolean> {
  if (!m.runId) return false;
  try {
    const info = await getRunTermInfo(m.runId); if (!info) return false;
    const r = await runShellOn(info.machine, `tmux list-clients -t ${shq('=' + info.session)} -F '#{client_activity}' 2>/dev/null`, 4000);
    const now = Date.now() / 1000;
    return r.stdout.split('\n').some((l) => { const t = Number(l.trim()); return t > 0 && now - t < TERMINAL_MS / 1000; });
  } catch { return false; }
}
function onStateChange(id: string, prev: ChatState, s: ChatState): void {
  const m = getChat(id); if (!m || m.quiet) return;
  if (s === 'ask' && prev !== 'ask') {
    const a = [...(lives.get(id)?.asks.values() ?? [])][0];
    // 「터미널 키」(앱이 모르는 화면: 모델 고르기 · 구독 안내 …)는 맥에서 뭘 치는 중일 때가 많다 → 1분 뒤에도 그대로면 알린다
    const wait = a?.kind === 'keys' ? 60000 : 0;
    setTimeout(() => {
      void (async () => {
        const l = lives.get(id); if (l?.state !== 'ask') return;
        if (await terminalBusy(m)) { logSkip(id, 'ask', '터미널 앞에 있음'); return; }
        await pushNotify({ chatId: id, kind: 'ask', title: `${m.title} · 물어봄`, body: a?.summary || '허락을 기다려요' });
      })();
    }, wait);
  }
  if (prev === 'run' && s === 'idle') {
    // 잠깐 쉬었다 다시 도는 것(도구 사이 · 에이전트 사이)은 알리지 않는다
    clearTimeout(finishTimers.get(id));
    finishTimers.set(id, setTimeout(() => {
      finishTimers.delete(id);
      if (lives.get(id)?.state !== 'idle') return;
      const mm = getChat(id); if (!mm) return;
      // 같은 답으로 또 「끝남」이 가던 것(에이전트가 10분 조용 → run→idle 되돌이, 200건 중 20건): 답 지문이 같으면 건넌다
      const fp = `${mm.sid}|${mm.last}`;
      if (notifiedDone.get(id) === fp) { logSkip(id, 'done', '같은 답'); return; }
      notifiedDone.set(id, fp);
      mm.doneAt = Date.now(); save(); announce(id);
      void pushNotify({ chatId: id, kind: 'done', title: `${mm.title} · 끝남`, body: doneBody(mm) });
    }, 8000));
  }
  // 돌다가 죽거나 터미널이 사라진 것도 한 번 알린다(밤새 죽은 세션을 아침까지 몰랐다)
  if ((prev === 'run' || prev === 'ask') && (s === 'error' || s === 'gone')) {
    clearTimeout(finishTimers.get(id));
    void pushNotify({ chatId: id, kind: 'stop', title: `${m.title} · 멈춤`, body: s === 'gone' ? '터미널이 사라졌어요' : '클로드가 꺼졌어요. 맥에서 다시 열어야 해요' });
  }
  if (s === 'run') clearTimeout(finishTimers.get(id));
}
/** 끝남 알림 한 줄: 「할 일 n · 링크 m · 첫 문장」(상자 선 · 마크다운 뺌). 알림만 보고 열지 말지 정하게 */
export function doneBody(m: ChatMeta): string {
  const full = lastFinal.get(m.id) ?? m.last;
  const clean = (s: string) => s.replace(/^[\s╌─━═│┃┌┐└┘├┤╭╮╰╯]+$/gm, '').replace(/\*\*|`|^#+\s*/gm, '').replace(/\n{2,}/g, '\n').trim();
  const t = clean(full);
  const todoAt = t.search(/^(오너 )?할 일\s*$/m); const linkAt = t.search(/^링크\s*$/m);
  const head = t.slice(0, Math.min(...[todoAt, linkAt].filter((x) => x >= 0), t.length));
  const todoPart = todoAt >= 0 ? t.slice(todoAt, linkAt > todoAt ? linkAt : undefined) : '';
  const linkPart = linkAt >= 0 ? t.slice(linkAt) : '';
  const nTodo = (todoPart.match(/^\s*\d+\.\s/gm) ?? []).length;
  const nLink = (linkPart.match(/https?:\/\/|~\/|\/Users\//g) ?? []).length;
  const first = head.replace(/\s+/g, ' ').trim();
  const parts = [nTodo ? `할 일 ${nTodo}` : '', nLink ? `링크 ${nLink}` : ''].filter(Boolean);
  const body = (parts.length ? parts.join(' · ') + ' · ' : '') + (first || '답이 왔어요');
  return body.slice(0, 200);
}
const lastFinal = new Map<string, string>();   // 대화 → 마지막 답의 끝 보고 전체(알림 본문용. m.last 는 200자)
function logSkip(id: string, kind: string, why: string): void {
  try { fs.appendFileSync(path.join(path.dirname(storePath()), 'push-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), chatId: id, kind, title: '', body: '', sent: [`건넘(${why}):0`] }) + '\n'); } catch { /* 기록은 덤 */ }
}

// ── 서브에이전트 ──
// 메인 claude 가 에이전트를 뒤에 돌려 놓고 턴을 끝내면 화면은 쉬는데 일은 돈다(오너 「끝남으로 나온다」 10/30).
// claude 가 남기는 것만 읽는다: <대본 폴더>/<세션>/subagents/agent-<id>.{meta.json,jsonl}
// 끝남 = 메인 대본에 그 id 의 task-notification · task_status(끝) · (앞에서 돈 것은) tool_result 가 에이전트 마지막 기록 뒤에 있다.
const AGENT_STALE_MS = 3 * 60 * 60 * 1000;   // 이보다 오래 조용하면 죽은 것으로 본다(claude 가 꺼진 채 남은 것)
const AGENT_KEEP_MS = 15 * 60 * 1000;        // 끝난 것도 이만큼은 목록에 남긴다
// 뒤에서 돌린 셸(Bash run_in_background)도 같은 알림으로 끝난다 → 같이 센다
interface BgShell { id: string; cmd: string; ts: number }
const endIdx = new Map<string, { n: number; rows: unknown[]; ends: Map<string, number>; shells: Map<string, BgShell>; calls: Map<string, number> }>();
function agentIndex(f: string) {
  const rows = transcriptRows(f) as Array<Record<string, any>>;
  let c = endIdx.get(f);
  if (!c || c.rows !== rows || c.n > rows.length) { c = { n: 0, rows, ends: new Map(), shells: new Map(), calls: new Map() }; endIdx.set(f, c); }
  const put = (k: string, t: number) => { if (t > (c!.ends.get(k) ?? 0)) c!.ends.set(k, t); };
  for (; c.n < rows.length; c.n++) {
    const r = rows[c.n]!; const ts = Date.parse(r.timestamp ?? '') || 0;
    const txt = typeof r.content === 'string' ? r.content : typeof r.message?.content === 'string' ? r.message.content : '';
    if (txt.includes('<task-notification>')) {
      for (const m of txt.matchAll(/<task-id>([\w-]+)<\/task-id>/g)) put(m[1]!, ts);
      for (const m of txt.matchAll(/<tool-use-id>([\w-]+)<\/tool-use-id>/g)) put('n:' + m[1]!, ts);
    }
    if (r.type === 'assistant' && Array.isArray(r.message?.content)) for (const b of r.message.content) {
      if (b?.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.id) c.calls.set(b.id, ts);   // 맡긴 턴(대화에서 보기)
      if (b?.type === 'tool_use' && b.name === 'Bash' && b.input?.run_in_background === true) c.shells.set(b.id, { id: b.id, cmd: String(b.input.description || b.input.command || '').replace(/\s+/g, ' ').slice(0, 120), ts });
    }
    const a = r.attachment;
    if (a?.type === 'task_status' && a.taskId && a.status && a.status !== 'running') put(String(a.taskId), ts);
    if (Array.isArray(r.message?.content)) for (const b of r.message.content) if (b?.type === 'tool_result' && b.tool_use_id) put('tool:' + b.tool_use_id, ts);
  }
  return c;
}
const AGENT_SLOW_MS = 30 * 60 * 1000;   // 끝남 표시 없이 이만큼 기록이 없으면 「오래 조용」(노란 카드). 여전히 작업 중으로 센다
type AgentStep = { ts: number; text: string };
// 단계 한 줄: 셸은 설명(description)이 있으면 그걸로(명령 앞 「cd <긴 경로> &&」 만 보이던 것), 없으면 앞의 cd 를 뗀다
const toolLine = (tu: any): string => {
  let s = tu.name === 'Bash' && tu.input?.description ? String(tu.input.description).replace(/\s+/g, ' ') : summarize(tu.name, tu.input);
  if (tu.name === 'Bash') s = s.replace(/^cd\s+\S+\s*(&&|;)\s*/, '');
  return (s === tu.name ? tu.name : `${tu.name} · ${s}`).slice(0, 200);
};
const textOf = (content: any[]): string => content.filter((x) => x?.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n').trim();
/** 첫 줄(맡긴 일)을 읽는다. 첫 줄이 길 수 있어 256KB 까지 */
function firstRow(fd: number, size: number): Record<string, any> | null {
  const b = Buffer.alloc(Math.min(262144, size)); fs.readSync(fd, b, 0, b.length, 0);
  const s = b.toString('utf8'); const nl = s.indexOf('\n');
  try { return JSON.parse(nl < 0 ? s : s.slice(0, nl)); } catch { return null; }
}
const promptOf = (r: Record<string, any> | null): string => {
  const c = r?.message?.content; return (typeof c === 'string' ? c : Array.isArray(c) ? textOf(c) : '').trim();
};
interface AgentTail { mt: number; current: string; started: number; finished: boolean; prompt: string; steps: AgentStep[]; note: string; result: string }
const agentCur = new Map<string, AgentTail>();
/** 에이전트 대본 꼬리: 지금 쓰는 도구 · 최근 단계 3 · 중간에 남긴 말 · 결과 · 끝냈는지(마지막 답이 글로 끝났거나 SubagentHandback) */
function agentProgress(f: string, mt: number): AgentTail {
  const hit = agentCur.get(f); if (hit && hit.mt === mt) return hit;
  let current = '', started = hit?.started ?? 0, finished = false, prompt = hit?.prompt ?? '', note = '', result = '';
  const steps: AgentStep[] = [];
  try {
    const size = fs.statSync(f).size, fd = fs.openSync(f, 'r');
    try {
      if (!started) { const r = firstRow(fd, size); started = Date.parse(r?.timestamp ?? '') || 0; prompt = promptOf(r).slice(0, 600); }
      const n = Math.min(131072, size), b = Buffer.alloc(n); fs.readSync(fd, b, 0, n, size - n);
      const lines = b.toString('utf8').split('\n').reverse();
      let first = true;
      for (const line of lines) {
        let j: Record<string, any>; try { j = JSON.parse(line); } catch { continue; }
        const content = j.type === 'assistant' && Array.isArray(j.message?.content) ? j.message.content : null;
        if (!content) continue;
        const ts = Date.parse(j.timestamp ?? '') || 0;
        const tus = content.filter((x: any) => x?.type === 'tool_use');
        const hb = tus.find((x: any) => x.name === 'SubagentHandback');
        if (first) {
          if (hb) { finished = true; result = String(hb.input?.message ?? ''); }
          else if (!tus.length && j.message?.stop_reason === 'end_turn') { finished = true; result = textOf(content); }
          else if (tus.length) current = toolLine(tus[tus.length - 1]);
          first = false;
        }
        for (const tu of tus.slice().reverse()) if (tu.name !== 'SubagentHandback' && steps.length < 3) steps.push({ ts, text: toolLine(tu) });
        if (!note && !finished) { const t = textOf(content); if (t) note = t; }
        if (steps.length >= 3 && (note || finished)) break;
      }
    } finally { fs.closeSync(fd); }
  } catch { /* 읽다 실패 → 빈 줄 */ }
  const v: AgentTail = { mt, current: current.slice(0, 160), started, finished, prompt, steps, note: note.slice(0, 300), result: result.slice(0, 600) };
  agentCur.set(f, v); return v;
}
// meta.json 은 끝날 때 finished:true 로 다시 쓰인다 → 파일 시각이 바뀔 때만 다시 읽는다(폴링마다 에이전트 42개를 다시 읽었다)
const metaCache = new Map<string, { mt: number; meta: Record<string, any> }>();
function agentMeta(p: string): Record<string, any> {
  let mt = 0; try { mt = fs.statSync(p).mtimeMs; } catch { return {}; }
  const c = metaCache.get(p); if (c && c.mt === mt) return c.meta;
  let meta: Record<string, any> = {}; try { meta = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
  if (metaCache.size > 2000) metaCache.clear();
  metaCache.set(p, { mt, meta }); return meta;
}
function subAgents(transcript: string): SubAgent[] {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  let names: string[] = []; try { names = fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')); } catch { /* 에이전트 없음 · 셸만 볼 수 있다 */ }
  const now = Date.now();
  const ix = agentIndex(transcript);
  const out: SubAgent[] = [];
  for (const n of names) {
    const jf = path.join(dir, n);
    let mt = 0; try { mt = fs.statSync(jf).mtimeMs; } catch { continue; }
    if (now - mt > AGENT_STALE_MS) continue;
    const id = n.replace(/^agent-/, '').replace(/\.jsonl$/, '');
    const meta = agentMeta(path.join(dir, `agent-${id}.meta.json`));
    // 백그라운드는 띄우자마자 「launched」 tool_result 가 오므로 알림만 끝으로 친다
    const fg = meta.requestShape && meta.requestShape !== 'background';
    const end = Math.max(ix.ends.get(id) ?? 0, fg && meta.toolUseId ? (ix.ends.get('tool:' + meta.toolUseId) ?? 0) : 0);
    const pr = agentProgress(jf, mt);
    // 끝 = Claude Code 의 끝남 표시(meta.finished) · 에이전트가 끝 보고를 씀 · 메인에 끝 알림. 조용한 시간으로 추측하지 않는다(긴 빌드가 「끝남」으로 보였다)
    const running = meta.finished !== true && !pr.finished && end < mt - 1000;
    if (!running && now - Math.max(mt, end) > AGENT_KEEP_MS) continue;
    const tu = meta.toolUseId ? String(meta.toolUseId) : undefined;
    out.push({
      id, desc: String(meta.description ?? meta.agentType ?? '에이전트').slice(0, 120), started: pr.started || mt, updated: mt,
      current: running ? pr.current : '', running,
      slow: running && now - mt > AGENT_SLOW_MS ? true : undefined,
      type: meta.agentType ? String(meta.agentType) : undefined,
      parent: meta.parentAgentId ? String(meta.parentAgentId) : undefined,
      depth: typeof meta.spawnDepth === 'number' ? meta.spawnDepth : undefined,
      prompt: pr.prompt || undefined, steps: running && pr.steps.length ? pr.steps : undefined,
      note: running && pr.note ? pr.note : undefined, result: !running && pr.result ? pr.result : undefined,
      ended: running ? undefined : Math.max(end, meta.finished ? mt : 0) || mt,
      turnTs: tu ? ix.calls.get(tu) : undefined,
    });
  }
  // 백그라운드 셸: 끝 알림(같은 tool-use-id)이 아직 없으면 도는 중
  for (const sh of ix.shells.values()) {
    if (now - sh.ts > AGENT_STALE_MS) continue;
    const end = ix.ends.get('n:' + sh.id) ?? 0;
    const running = end < sh.ts;
    if (!running && now - end > AGENT_KEEP_MS) continue;
    out.push({ id: sh.id, desc: '셸 · ' + (sh.cmd || '명령'), started: sh.ts, updated: running ? sh.ts : end, current: '', running, shell: true, ended: running ? undefined : end, turnTs: sh.ts });
  }
  // 도는 것은 전부, 끝난 것은 15분(위에서 거름). 위가 최근에 맡긴 것
  return out.sort((a, b) => Number(b.running) - Number(a.running) || b.started - a.started).slice(0, 60);
}
/** 「단계 전체」: 에이전트 대본 전체에서 맡긴 일 전문 · 단계 전부(최근 순) · 중간에 남긴 말 · 결과 */
export function agentDetail(chatId: string, agentId: string): Record<string, unknown> | null {
  const m = getChat(chatId); if (!m) return null;
  const sid = m.sid; if (!sid) return null;
  const f = findTranscript(sid); if (!f) return null;
  if (!/^[\w-]+$/.test(agentId)) return null;
  const jf = path.join(f.replace(/\.jsonl$/, ''), 'subagents', `agent-${agentId}.jsonl`);
  let raw = ''; try { raw = fs.readFileSync(jf, 'utf8'); } catch { return null; }
  const meta = agentMeta(jf.replace(/\.jsonl$/, '.meta.json'));
  const steps: AgentStep[] = [], notes: AgentStep[] = []; let prompt = '', result = '', started = 0, nTools = 0;
  for (const line of raw.split('\n')) {
    let j: Record<string, any>; try { j = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(j.timestamp ?? '') || 0;
    if (!started && ts) started = ts;
    if (!prompt && j.type === 'user') { prompt = promptOf(j); continue; }
    if (j.type !== 'assistant' || !Array.isArray(j.message?.content)) continue;
    const t = textOf(j.message.content); if (t) notes.push({ ts, text: t.slice(0, 2000) });
    for (const tu of j.message.content) if (tu?.type === 'tool_use') {
      if (tu.name === 'SubagentHandback') { result = String(tu.input?.message ?? ''); continue; }
      nTools++; steps.push({ ts, text: toolLine(tu) });
    }
  }
  if (!result && meta.finished && notes.length) result = notes.pop()!.text;
  return { id: agentId, desc: String(meta.description ?? meta.agentType ?? '에이전트'), type: meta.agentType ?? null, started,
    prompt: prompt.slice(0, 20000), tools: nTools, steps: steps.reverse().slice(0, 300), notes: notes.reverse().slice(0, 30), result: result.slice(0, 20000) };
}

/** 객관식 탭 줄에서 지금 질문 번호(색으로만 보여서 -e 로 한 번 더 읽는다) */
async function choiceTab(info: { machine: Parameters<typeof runShellOn>[0]; session: string }): Promise<number> {
  const r = await runShellOn(info.machine, `tmux capture-pane -p -e -J -t ${shq(info.session)} 2>/dev/null | grep '←' | tail -1`, 6000);
  return r.ok ? currentTab(r.stdout) : 0;
}

async function pollTmux(id: string): Promise<void> {
  const m = getChat(id); if (!m?.runId) return;
  const st = tmuxState.get(id) ?? { screen: '', mtime: 0 }; tmuxState.set(id, st);
  const p = await paneInfo(m.runId);
  if (!p) {
    // 한 번 못 읽었다고 오류로 보이지 않는다. 세 번 이어지면 터미널이 없는 것
    st.fails = (st.fails ?? 0) + 1;
    if (st.fails >= 3) {
      const info = await getRunTermInfo(m.runId);
      const has = info ? (await runShellOn(info.machine, `tmux has-session -t ${shq('=' + info.session)} 2>/dev/null && echo yes`, 6000)).stdout.includes('yes') : false;
      setState(id, has ? 'error' : 'gone');
    }
    return;
  }
  st.fails = 0;
  const c = classify(p.screen);
  const lc = liveClaudeFor(p.info.session);
  if (c.state === 'idle' && lc?.status === 'busy') c.state = 'run';
  // 메인이 쉬어도 서브에이전트가 돌면 작업 중이다(claude 가 꺼져 있으면 남은 기록은 안 센다)
  const sid = await tmuxSid(m);
  const f = sid ? findTranscript(sid) : null;
  const agents = f && lc ? subAgents(f) : [];
  // 뒤에서 도는 셸은 세지 않는다: 개발 서버 · 감시처럼 안 끝나는 것, 끊겨 끝 알림이 안 온 것이 터미널은 쉬는데 몇 시간 「작업 중」으로 남겼다(11/01 오너).
  // 셸이 끝나면 claude 가 알림을 받아 다시 돌므로 그때 작업 중이 된다
  const nRun = agents.filter((a) => a.running && !a.shell).length;
  if (c.state === 'idle' && nRun) { c.state = 'run'; c.current = `백그라운드 ${nRun}개 실행 중`; }
  if (c.ask?.kind === 'choice' && (c.ask.tabs?.length ?? 0) > 1) c.ask.tab = await choiceTab(p.info);
  const hints = screenHints(p.screen); if (hints.length) tmuxHint.set(id, hints);
  const l = live(id);
  l.current = c.current;
  const agKey = JSON.stringify(agents);
  // 단계 · 지금 하는 일만 바뀐 것은 3초에 한 번만 보낸다. 서브에이전트가 도구를 쓸 때마다 보내니 앱이 대화 화면을 쉬지 않고 다시 그렸다(12/10)
  if (agKey !== JSON.stringify(l.agents ?? [])) {
    const shape = (xs: SubAgent[]) => xs.map((a) => `${a.id}:${a.running ? 1 : 0}`).join(',');
    const now = Date.now();
    if (shape(agents) !== shape(l.agents ?? []) || now - (l.agentsAt ?? 0) >= 3000) {
      l.agents = agents; l.agentsAt = now; emit(id, { t: 'agents', agents }); announce(id);
    }
  }
  const prevAsk = st.ask?.id;
  st.ask = c.ask;
  l.asks = new Map(c.ask ? [[c.ask.id, c.ask]] : []);
  if (c.ask && c.ask.id !== prevAsk) emit(id, { t: 'ask', ask: c.ask });
  if (!c.ask && prevAsk) emit(id, { t: 'answered', id: prevAsk, allow: true });
  setState(id, c.state);
  if (c.state === 'run' && st.cur !== l.current) { st.cur = l.current; emit(id, { t: 'state', state: 'run', current: l.current }); }
  // 작업 중에는 화면에 차오르는 답을 그대로(대본은 문단이 끝나야 적힌다)
  const lv = c.state === 'run' ? liveText(p.screen) : '';
  if (lv !== (st.live ?? '')) { st.live = lv; emit(id, { t: 'live', text: lv }); }
  const mt = f ? fs.statSync(f).mtimeMs : 0;
  const hintKey = (tmuxHint.get(id) ?? []).join('|');
  if (mt && (mt !== st.mtime || hintKey !== (st as { hk?: string }).hk)) {
    (st as { hk?: string }).hk = hintKey;
    st.mtime = mt;
    const turns = readTurns(m, 300, tmuxHint.get(id));
    const lastA = [...turns].reverse().find((t) => t.role === 'assistant' && t.text.trim());
    // 한 답 안의 중간 안내(「확인하는 중이에요」)가 아니라 끝 보고를 남긴다. 끝 보고가 아직 없으면(도구 중) 지금까지 글의 끝부분
    if (lastA) {
      m.last = (lastA.final?.trim() ? lastA.final : lastA.text.split('\n\n').slice(-1)[0] ?? lastA.text).replace(/\s+/g, ' ').slice(0, 200);
      lastFinal.set(id, (lastA.final?.trim() ? lastA.final : lastA.text).slice(-4000));
    }
    m.updated = Math.max(m.updated, mt); save();
    // 바뀐 데부터만 보낸다(중계 길에서 가볍게). 앞이 달라졌으면 from 0
    const prev = st.sent ?? [];
    let from = 0;
    while (from < prev.length && from < turns.length && prev[from]!.role === turns[from]!.role && prev[from]!.text === turns[from]!.text
      && (prev[from]!.tools?.length ?? 0) === (turns[from]!.tools?.length ?? 0)) from++;
    if (from === prev.length && from === turns.length) { announce(id); return; }
    st.sent = turns;
    from = backToAnswer(turns, from);
    emit(id, { t: 'patch', from, turns: turns.slice(from), total: turns.length });
    announce(id);
  }
}

/** 화면에서 마지막 입력(❯ …) 아래, 아래쪽 상자 위의 글 — 작업 중에 차오르는 답 */
function liveText(screen: string): string {
  const lines = screen.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*❯\s+\S/.test(lines[i]!) ) { start = i + 1; break; }
  if (start < 0) return '';
  let end = lines.length;
  for (let i = lines.length - 1; i >= start; i--) if (/^─{10,}/.test(lines[i]!.trim())) end = i;
  // 화면은 ⏺ 로 시작하는 덩어리들이다. claude 가 쓴 글 덩어리만 남긴다 —
  // 도구 덩어리(⏺ Bash(…) · 설명 줄 + ⎿ 출력), 상태 줄(✻ · ✔ Update installed · (ctrl+b …))은 대화 글이 아니다(오너 「맥 화면 정리」 10/30)
  const blocks: string[][] = [];
  let cur: string[] | null = null;
  for (const raw of lines.slice(start, end)) {
    const x = raw.replace(/\s+$/, '');
    if (/^(⏺|●)\s/.test(x)) { cur = [x.replace(/^(⏺|●)\s+/, '')]; blocks.push(cur); continue; }
    if (cur && (x === '' || /^\s{2}/.test(x))) { cur.push(x.replace(/^\s{2}/, '')); continue; }
    cur = null;   // 덩어리 밖(상태 줄 · 안내 줄)
  }
  const prose = blocks.filter((b) => {
    const head = b[0] ?? '';
    if (/^[A-Z][\w-]*\(/.test(head)) return false;                     // Bash( · Read( · Update( …
    if (b.some((l) => /^\s*⎿/.test(l))) return false;                   // 도구 출력이 붙은 덩어리
    if (/·\s*\d+(\.\d+)?[sm]\b|\(ctrl\+/.test(head)) return false;      // 도는 중인 도구 설명 줄
    return true;
  }).map((b) => b.join('\n').trim()).filter(Boolean);
  return prose.join('\n\n').replace(/\n{3,}/g, '\n\n').trim().slice(-4000);
}

/** /api/health 용: 대화마다 폴링 횟수 · 평균 ms · 최대 · 마지막 때 */
const pollStat = new Map<string, { n: number; ms: number; at: number; max: number }>();
export function pollStats() {
  const out: Record<string, { n: number; avgMs: number; maxMs: number; agoS: number }> = {};
  for (const [id, p] of pollStat) out[id] = { n: p.n, avgMs: p.n ? Math.round(p.ms / p.n) : 0, maxMs: p.max, agoS: Math.round((Date.now() - p.at) / 1000) };
  return out;
}
function ensurePolling(id: string): void {
  const st = tmuxState.get(id) ?? { screen: '', mtime: 0 }; tmuxState.set(id, st);
  if (st.polling) return;
  st.polling = true;
  const tick = async () => {
    const l = lives.get(id);
    const watching = (l?.subs.size ?? 0) > 0 || (l && l.state !== 'idle');
    const t0 = Date.now();
    try { await pollTmux(id); } catch { /* 다음 번에 */ }
    const ms = Date.now() - t0; const ps = pollStat.get(id) ?? { n: 0, ms: 0, at: 0, max: 0 };
    ps.n++; ps.ms += ms; ps.at = Date.now(); ps.max = Math.max(ps.max, ms); pollStat.set(id, ps);
    if (!getChat(id)) { st.polling = false; pollStat.delete(id); return; }
    setTimeout(tick, watching ? 1500 : 6000);
  };
  void tick();
}

/** 데몬이 뜰 때 tmux 대화들의 상태 보기를 시작한다(목록의 작업 중 · 물어봄) */
/** 예약 보내기 */
export function addSchedule(id: string, text: string, at: number): ChatMeta {
  const m = getChat(id); if (!m) throw new Error('not found');
  const t = String(text).trim(); if (!t) throw new Error('text required');
  if (!Number.isFinite(at) || at < Date.now() - 60_000 || at > Date.now() + 7 * 86_400_000) throw new Error('bad time');
  m.scheduled = [...(m.scheduled ?? []), { id: randomUUID().slice(0, 8), text: t.slice(0, 20000), at }].sort((a, b) => a.at - b.at).slice(0, 20);
  save(); announce(id);
  return m;
}
export function removeSchedule(id: string, sid: string): ChatMeta {
  const m = getChat(id); if (!m) throw new Error('not found');
  m.scheduled = (m.scheduled ?? []).filter((x) => x.id !== sid); if (!m.scheduled.length) delete m.scheduled;
  save(); announce(id);
  return m;
}
let scheduling = false;
async function runSchedules(): Promise<void> {
  if (scheduling) return; scheduling = true;
  try {
    const now = Date.now();
    for (const m of metas) {
      const due = (m.scheduled ?? []).filter((x) => x.at <= now);
      if (!due.length) continue;
      m.scheduled = (m.scheduled ?? []).filter((x) => x.at > now); if (!m.scheduled.length) delete m.scheduled;
      save(); announce(m.id);
      for (const x of due) {
        try {
          await sendAny(m.id, x.text);
          void pushNotify({ chatId: m.id, kind: 'done', title: `${m.title} · 예약 보냄`, body: x.text.slice(0, 180) });
        } catch (e) {
          // 질문을 기다리는 중이면 지우지 않고 다시 본다(처음 한 번 알림). 30분 넘게 막히면 접는다
          const waited = now - x.at;
          if (e instanceof BlockedError && waited < 30 * 60_000) {
            m.scheduled = [...(m.scheduled ?? []), { ...x, blocked: true }].sort((a, b) => a.at - b.at);
            save(); announce(m.id);
            if (!x.blocked) void pushNotify({ chatId: m.id, kind: 'ask', title: `${m.title} · 예약 대기`, body: `${(e as Error).message} · 풀리면 보낼게요` });
          } else {
            void pushNotify({ chatId: m.id, kind: 'ask', title: `${m.title} · 예약 못 보냄`, body: `${(e as Error).message} · ${x.text.slice(0, 120)}` });
          }
        }
      }
    }
  } finally { scheduling = false; }
}

// 예약은 데몬이 뜨자마자부터 본다(대화 창을 안 열어도)
setInterval(() => void runSchedules(), 15_000).unref();

let watchStarted = false;
export function startTmuxWatch(): void {
  // 대화마다 1.5초씩 띄워 시작한다: 한꺼번에 시작하면 큰 대본(500MB) 열두 개의 첫 읽기(각 3~5초, 동기)가 이벤트 루프를 1분 가까이 막아
  // 재시작 직후 모든 요청이 2~45초 걸렸다(11/02 실측). 데몬 자체는 2초면 뜬다
  void syncSessions().then(() => { let i = 0; for (const m of metas) if (m.runId) setTimeout(() => ensurePolling(m.id), i++ * 1500); });
  // 대화를 열 때마다 불린다 — 타이머는 한 번만(전에는 열 때마다 하나씩 늘었다)
  if (watchStarted) return; watchStarted = true;
  setInterval(() => void syncSessions(), 20000);
}

export async function adoptRun(runId: number, title?: string): Promise<ChatMeta> {
  if (dismissed.delete(runId)) saveDismissed();   // 다시 넘겨 받으면 지운 표시를 푼다(맞추기는 지운 것을 안 넘긴다)
  const ex = metas.find((m) => m.runId === runId);
  if (ex) return ex;
  const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
  const r = rr[0]; if (!r || !r.tmuxWindow) throw new Error('that session has no terminal');
  const m: ChatMeta = {
    id: randomUUID().slice(0, 8), title: title || r.title || path.basename(r.worktreePath), cwd: r.worktreePath,
    sid: '', model: '', mode: 'auto', created: Date.now(), updated: Date.now(), last: '', runId,
  };
  metas.push(m); save(); announce(m.id); ensurePolling(m.id);
  return m;
}

/** 새 대화 = 새 coxpit 세션(tmux)을 그 폴더에 열고 붙는다. 맥 coxpit 화면에도 세션으로 뜬다 */
export async function openTmuxChat(cwd: string, title?: string, create?: boolean, resumeSid?: string): Promise<ChatMeta> {
  const dir = path.resolve(cwd.replace(/^~(?=$|\/)/, os.homedir()));
  if (create && !fs.existsSync(dir)) {
    if (!dir.startsWith(os.homedir() + path.sep)) throw new Error('new folders go under your home folder');
    fs.mkdirSync(dir, { recursive: true });
    try { execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, timeout: 10000 }); } catch { /* git 없음 */ }
  }
  const open = (await db.select().from(agentRuns)).filter((x) => x.worktreePath === dir && x.tmuxWindow && x.status !== 'closed');
  const ex = open.sort((a, b) => b.id - a.id)[0];
  // 이전 대화를 잇는 거면 그 폴더에 열린 세션이 있어도 새로 연다(있는 세션은 다른 대화다)
  if (ex && !resumeSid && (await getRunTermInfo(ex.id))) return adoptRun(ex.id, title || path.basename(dir));
  const r = await openSessionAt('local', dir, title || path.basename(dir));
  if (!r.ok || !r.runId) throw new Error(r.detail || 'could not open a session');
  const m = await adoptRun(r.runId, title || path.basename(dir));
  if (resumeSid && findTranscript(resumeSid)) { m.sid = resumeSid; save(); }   // 이전 대화를 이 세션에서 잇는다
  return m;
}

/** claude 가 무언가를 묻고 기다리는 중(폴더 믿기 · 허락 · 고르기). 이때 글을 넣고 엔터를 치면 엉뚱한 답이 된다
 *  — 폴더 믿기는 기본 선택이 「No, exit」라 claude 가 꺼진다(10/30 예약 시험) */
export class BlockedError extends Error {}
function blockingPrompt(screen: string): string | null {
  const tail = screen.split('\n').filter((x) => x.trim()).slice(-14).join('\n');
  if (/trust this folder|Do you trust the files|one you trust/i.test(tail)) return '폴더 믿기';
  if (/Do you want to (proceed|make this edit|create|run)|❯\s*1\.\s*Yes|Enter to confirm|Esc to cancel/i.test(tail)) return '확인';
  return null;
}

async function tmuxSend(m: ChatMeta, text: string): Promise<void> {
  let p = await paneInfo(m.runId!);
  // 재부팅 등으로 tmux 창이 없어졌으면 그 자리에 새로 만든다 → 아래에서 셸로 보고 claude --resume 으로 잇는다
  if (!p && (await ensureRunTmux(m.runId!)) === 'revived') p = await paneInfo(m.runId!);
  if (!p) throw new Error('the terminal session is gone');
  if (!SHELLS.has(p.cmd)) {
    const b = blockingPrompt(p.screen);
    if (b) throw new BlockedError(`claude 가 ${b} 질문에 답을 기다려요. 맥에서(또는 앱의 허락 단추로) 먼저 답해 주세요`);
  }
  const t = shq(p.info.session);
  // claude 가 안 떠 있으면(셸 프롬프트) 먼저 띄운다. coxpit 심이 이 세션의 대화로 잇는다
  if (SHELLS.has(p.cmd)) {
    let flags = m.mode && m.mode !== 'default' ? ` --permission-mode ${m.mode}` : '';
    if (m.sid && findTranscript(m.sid)) flags += ` --resume ${m.sid}`;
    // 창의 zsh 가 PATH 를 다시 짜서 심이 안 잡히는 맥이 있다(11/02) → 심 폴더를 앞에 붙인다(심은 세션 id 태깅만, 토큰은 넣지 않는다)
    await runShellOn(p.info.machine, `tmux send-keys -t ${t} ${shq(`PATH="$HOME/.coxpit/shim:$PATH" claude${flags}`)} Enter`, 8000);
    let up = false, trust = false;
    for (let i = 0; i < 600; i++) {   // 폴더 믿기 · 새 MCP 서버 같은 질문에 앱 카드로 답할 시간까지 5분
      await new Promise((r) => setTimeout(r, 500));
      const q = await paneInfo(m.runId!);
      if (!q) break;
      const last = q.screen.split('\n').filter((x) => x.trim()).slice(-6).join('\n');
      if (SHELLS.has(q.cmd) && i > 6 && /command not found: claude|\$ $|% $/.test(last)) break;   // 안 떴거나 꺼졌다
      if (/trust this folder|Do you trust the files/i.test(last + q.screen.slice(-1500))) { trust = true; if (i % 4 === 0) void pollTmux(m.id); continue; }
      if (!SHELLS.has(q.cmd) && blockingPrompt(q.screen)) { trust = true; if (i % 4 === 0) void pollTmux(m.id); continue; }   // MCP 등: 카드로 답하기를 기다린다
      if (!SHELLS.has(q.cmd) && /for shortcuts|mode on|shift\+tab/i.test(last)) { up = true; break; }
    }
    if (!up && trust) throw new BlockedError('claude 가 시작 질문(폴더 믿기 · MCP 등)에 답을 기다려요. 앱 카드로 먼저 답해 주세요');
    if (!up) { setState(m.id, 'error'); throw new Error('claude did not start in the terminal session. Open it on the Mac to check.'); }
  }
  // 여러 줄도 한 번에: 괄호 붙여넣기(bracketed paste)로 넣고 Enter
  const r = await runShellOn(p.info.machine,
    `printf %s ${shq(text)} | tmux load-buffer -b cxchat - && tmux paste-buffer -p -d -b cxchat -t ${t} && sleep 0.15 && tmux send-keys -t ${t} Enter`, 10000);
  if (!r.ok) throw new Error((r.stderr || r.stdout).trim().slice(0, 200) || 'send failed');
}

/** 키를 하나씩, 사이를 띄워 보낸다(한 번에 몰아 보내면 claude 화면이 못 알아듣는다) */
async function tmuxKeys(m: ChatMeta, keys: string): Promise<boolean> {
  const info = await getRunTermInfo(m.runId!); if (!info) return false;
  const t = shq(info.session);
  const cmd = keys.split(' ').map((k) => `tmux send-keys -t ${t} ${k}`).join(' && sleep 0.25 && ');
  const r = await runShellOn(info.machine, cmd, 8000);
  return r.ok;
}

export async function sendAny(id: string, text: string, cid?: string): Promise<void> {
  const m = getChat(id); if (!m) throw new Error('not found');
  if (cid) {
    const seen = recentCids.get(id) ?? [];
    if (seen.includes(cid)) return;   // 앱이 응답을 못 받고 다시 보낸 것 — 이미 쳤다
    recentCids.set(id, [...seen, cid].slice(-50));
  }
  if (!m.runId) return sendChat(id, text);
  const t = text.trim(); if (!t) throw new Error('empty');
  // 질문을 기다리는 중이면 화면에 내 말을 올리기 전에 막는다
  const pre = await paneInfo(m.runId);
  const b = pre && !SHELLS.has(pre.cmd) ? blockingPrompt(pre.screen) : null;
  if (b) {
    if (cid) recentCids.set(id, (recentCids.get(id) ?? []).filter((c) => c !== cid));   // 「다시 보내기」가 막히지 않게
    throw new BlockedError(`claude 가 ${b} 질문에 답을 기다려요. 맥에서(또는 앱의 허락 단추로) 먼저 답해 주세요`);
  }
  emit(id, { t: 'user', text: t, ts: Date.now() });
  touch(id, t); setState(id, 'run'); ensurePolling(id);
  await tmuxSend(m, t);
}
export async function answerAny(id: string, askId: string, allow: boolean, note?: string): Promise<boolean> {
  const m = getChat(id); if (!m) return false;
  if (!m.runId) return answerAsk(id, askId, allow, note);
  // claude 승인 화면: 1 = 예, Esc = 아니오. 폴더 믿기 화면은 두 번째 줄이 「예」
  const keys = askId === 'tmux-trust' ? (allow ? 'Down Enter' : 'Escape') : (allow ? '1' : 'Escape');
  const ok = await tmuxKeys(m, keys);
  if (ok) {
    const st = tmuxState.get(id); if (st) st.ask = undefined;   // 같은 질문이 다시 뜨면 새로 알린다
    emit(id, { t: 'answered', id: askId, allow }); setTimeout(() => void pollTmux(id), 600);
  }
  return ok;
}
/** 키 · 글을 한 걸음씩(사이 0.3초). 글은 send-keys -l 로 그대로 넣는다 */
async function tmuxSteps(m: ChatMeta, steps: Step[]): Promise<boolean> {
  const info = await getRunTermInfo(m.runId!); if (!info) return false;
  const t = shq(info.session);
  if (!steps.length) return true;
  const cmd = steps.map((x) => 'key' in x ? `tmux send-keys -t ${t} ${shq(x.key)}` : `tmux send-keys -t ${t} -l ${shq(x.lit)}`).join(' && sleep 0.3 && ');
  return (await runShellOn(info.machine, cmd, 30000)).ok;
}

/** 지금 떠 있는 질문(최신으로 한 번 더 읽는다) */
async function currentAsk(id: string): Promise<Ask | undefined> {
  await pollTmux(id);
  return tmuxState.get(id)?.ask;
}

/**
 * 객관식 · 번호 메뉴에 앱이 고른 답을 넣는다. 객관식은 지금 화면의 질문 하나씩이다(앱도 한 질문씩 보인다).
 */
export async function answerTmux(id: string, askId: string, b: { pick?: number; text?: string; answers?: ChoiceAnswer[]; move?: 'next' | 'prev' | 'close' }): Promise<{ ok: boolean; via?: 'keys' | 'text'; error?: string }> {
  const m = getChat(id); if (!m?.runId) return { ok: false, error: '터미널 대화가 아니에요' };
  const a = await currentAsk(id);
  if (!a || a.id !== askId) return { ok: false, error: '질문이 바뀌었거나 사라졌어요. 다시 열어 주세요' };
  const done = () => {
    const st = tmuxState.get(id); if (st) st.ask = undefined;
    lives.get(id)?.asks.clear();   // 다음 질문이 읽히기 전까지 옛 카드를 내주지 않는다
    emit(id, { t: 'answered', id: askId, allow: true }); setTimeout(() => void pollTmux(id), 600);
  };
  if (a.kind === 'menu') {
    const n = Number(b.pick);
    if (!a.options?.some((o) => o.n === n)) return { ok: false, error: '없는 선택지예요' };
    // 번호 없는 고르기는 커서를 옮겨 엔터, 번호 메뉴는 숫자
    const steps: Step[] = a.select
      ? [...Array(Math.abs(n - (a.cursor ?? 1))).fill({ key: n > (a.cursor ?? 1) ? 'Down' : 'Up' }), { key: 'Enter' }]
      : [{ key: String(n) }];
    const text = (b.text ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (text && !a.select) steps.push({ lit: text }, { key: 'Enter' });
    const ok = await tmuxSteps(m, steps);
    if (ok) done();
    return { ok, via: 'keys' };
  }
  if (a.kind === 'choice' && a.choices) {
    let steps: Step[];
    if (b.move === 'next') steps = [{ key: 'Right' }];
    else if (b.move === 'prev') steps = [{ key: 'Left' }];
    else if (b.move === 'close') steps = [{ key: 'Escape' }];
    else steps = choiceSteps({ multiSelect: !!a.multiSelect, options: a.choices, cursor: a.cursor, hasOther: a.hasOther }, (b.answers ?? [])[0] ?? {});
    if (!steps.length) return { ok: false, error: '고른 것이 없어요' };
    if (!(await tmuxSteps(m, steps))) return { ok: false, error: '키를 못 보냈어요' };
    // 넘어갔는지 화면으로 본다. 마지막 질문이면 답 확인 화면이 뜬다 → 제출(앱에서 이미 다 골랐다)
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 300));
      const p = await paneInfo(m.runId); if (!p) break;
      if (b.move !== 'prev' && b.move !== 'next' && /Ready to submit your answers/i.test(p.screen)) { await tmuxSteps(m, [{ key: '1' }]); done(); return { ok: true, via: 'keys' }; }
      const c = classify(p.screen);
      if (c.ask?.id !== a.id) { done(); return { ok: true, via: 'keys' }; }
    }
    return { ok: false, error: '키가 안 먹었어요. 터미널 키로 답해 주세요' };
  }
  return { ok: false, error: '이 질문은 허락 · 거절이나 터미널 키로 답해요' };
}

/** 비상구: 앱 키패드가 누른 키(정해 둔 것만)와 글 */
export async function padKeys(id: string, keys: string[], text?: string): Promise<boolean> {
  const m = getChat(id); if (!m?.runId) return false;
  const steps: Step[] = [];
  if (text) steps.push({ lit: text.replace(/[\r\n]+/g, ' ') });
  for (const k of keys) { if (!PAD_KEYS.has(k)) return false; steps.push({ key: k }); }
  const ok = await tmuxSteps(m, steps);
  if (ok) setTimeout(() => void pollTmux(id), 500);
  return ok;
}

export async function interruptAny(id: string): Promise<boolean> {
  const m = getChat(id); if (!m) return false;
  return m.runId ? tmuxKeys(m, 'Escape') : interruptChat(id);
}


/**
 * 맥 coxpit 의 열린 세션을 모두 대화 목록에 올린다(넘겨 받기 단계 없이 폰에서 다 보이게).
 * 닫히거나 지워진 세션의 대화는 목록에서 내린다. tmux 를 건드리지 않는다.
 */
let syncing: Promise<void> | null = null;
export function syncSessions(): Promise<void> {
  syncing ??= (async () => {
    try {
      const { tasks } = await import('./db/schema');
      const rows = await db.select().from(agentRuns);
      const ts = await db.select().from(tasks);
      const title = new Map(ts.map((t) => [t.id, t.title]));
      const openTasks = new Set(ts.filter((t) => t.status === 'open').map((t) => t.id));
      const open = rows.filter((r) => r.tmuxWindow && openTasks.has(r.taskId) && !dismissed.has(r.id));
      const openIds = new Set(open.map((r) => r.id));
      for (const r of open) if (!metas.some((m) => m.runId === r.id)) {
        try { await adoptRun(r.id, r.title || title.get(r.taskId) || undefined); } catch { /* 터미널 없음 */ }
      }
      for (const m of [...metas]) if (m.runId && !openIds.has(m.runId)) removeChat(m.id);
    } finally { syncing = null; }
  })();
  return syncing;
}
