/**
 * claude 터미널 화면에서 「입력을 기다리는 질문」을 가려내고, 앱이 고른 답을 키 순서로 바꾼다.
 *
 * 질문 모양은 셋이다.
 *  - choice: AskUserQuestion(객관식 · 체크리스트 · 여러 질문). 화면에 떠 있는 질문 하나를 읽는다.
 *    대본은 믿지 않는다: 질문 셋짜리가 답을 받기 전까지 대본에 안 적힌 적이 있다(10/30).
 *  - menu: 번호 줄이 있고 커서(❯)가 그 위에 있는 화면. 계획 승인(「Would you like to proceed?」) · 답 확인 화면 등.
 *  - keys: 막혀 있는데 위 둘이 아닌 것. 화면 끝을 그대로 보여 주고 앱이 키를 누른다(비상구).
 *
 * 객관식 화면 모양은 claude 판에 따라 둘이다(둘 다 읽는다. 표본은 test/fixtures/screens).
 *  - 옛 모양(2.1.314, 10월): 탭 줄 「← ☐ 머리 ☒ 머리 ✔ Submit →」, 끝에 「Chat about this」, 직접 입력 「Type something.」
 *  - 새 모양(2.1.355, 12월): 탭 줄 「Ask  머리 ✔   머리   Submit」(질문 하나면 「Ask · 머리」), 「Chat about this」 없음,
 *    직접 입력 「Type something else」, 답 확인은 「1. Submit answers · 2. Cancel」. 지금 탭은 반전 색.
 *
 * 키 순서는 claude 2.1.314 에서 직접 눌러 맞췄고(10/30), 2.1.355 에서 같은 순서가 먹는 것을 다시 확인했다(12/22).
 *  - 하나 고르기: 숫자 하나 → 고르고 다음 질문으로(질문이 하나뿐이면 바로 제출).
 *    미리보기가 붙은 질문은 숫자가 커서만 옮긴다 → 숫자 · 엔터.
 *  - 여럿 고르기: 숫자 = 체크 켜고 끄기(커서는 안 움직인다). 커서는 1번에서 시작,
 *    ↓ n번 = 「Type something」, ↓ n+1번 = 「Next / Submit」, 거기서 엔터.
 *  - 직접 입력: 하나 고르기는 숫자 n+1 로 그 줄에 간 뒤 글 · 엔터. 여럿 고르기는 ↓ n번 뒤 글(치면 체크된다).
 *  - 질문이 둘 이상이거나 여럿 고르기면 끝에 「Review your answers · Ready to submit」 화면 → 1.
 *  - 다른 질문으로: ← → (탭 줄).
 */

export interface QOption { label: string; description?: string }
export interface MenuOption { n: number; label: string }

export type ScreenAsk =
  | ({ kind: 'choice' } & ChoiceScreen)
  | { kind: 'menu'; title: string; body: string; options: MenuOption[]; select?: boolean; cursor?: number }
  | { kind: 'keys'; screen: string };

const OPT = /^\s*(?:❯\s*)?(\d{1,2})\.\s+(.+?)\s*$/;
const RULE = /^\s*[─━▔▁╌]{8,}\s*$/;

/** 화면이 AskUserQuestion 을 띄우고 있나(답 확인 화면은 menu 로 따로 잡힌다) */
export function isChoiceScreen(tail: string): boolean {
  if (/Chat about this/.test(tail) && /Type something|\n\s*\d+\.\s/.test(tail) && /Enter to select/i.test(tail)) return true;
  return newHead(tail.split('\n')) >= 0;
}

// ── 새 모양(2.1.355) ──
const NEW_TABS = /^\s*Ask\s{2,}\S.*\s{2,}Submit\s*$/;       // 질문 둘 이상 · 여럿 고르기
const NEW_ONE = /^\s*Ask\s+·\s+\S/;                         // 질문 하나
const NEW_FOOT = /↑\/↓ to navigate.*esc to cancel/i;
/** 새 모양 객관식의 탭 줄 자리. 바로 위가 구분선이고, 화면 끝이 「↑/↓ to navigate · … · esc to cancel」 이어야 한다. 없으면 -1 */
function newHead(all: string[]): number {
  const lines = all.map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  if (!lines.length || !NEW_FOOT.test(lines[lines.length - 1]!)) return -1;
  for (let i = lines.length - 2; i >= 1 && i > lines.length - 60; i--) {
    if (RULE.test(lines[i]!)) return -1;                    // 탭 줄보다 구분선이 먼저 나오면 이 모양이 아니다
    if ((NEW_TABS.test(lines[i]!) || NEW_ONE.test(lines[i]!)) && RULE.test(lines[i - 1]!)) return i;
  }
  return -1;
}
/** 새 모양 답 확인 화면: 탭 줄 아래 「1. Submit answers」. 옛 모양은 「Ready to submit your answers」 */
export function isReviewScreen(screen: string): boolean {
  if (/Ready to submit your answers/i.test(screen)) return true;
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const h = newHead(lines);
  return h >= 0 && lines.slice(h + 1).some((l) => /^\s*(?:❯\s*)?1\.\s+Submit answers\s*$/.test(l));
}
function parseChoiceNew(screen: string): ChoiceScreen | null {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const head = newHead(lines);
  if (head < 0) return null;
  const body = lines.slice(head + 1, lines.length - 1);
  if (body.some((l) => /[┌└│]/.test(l))) return null;       // 미리보기 상자가 붙은 새 모양은 아직 못 봤다 → 번호 메뉴로 둔다
  const hl = lines[head]!;
  const tabs: ChoiceScreen['tabs'] = [];
  if (NEW_ONE.test(hl)) tabs.push({ label: hl.replace(/^\s*Ask\s+·\s+/, '').trim(), done: false });
  else for (const t of hl.trim().split(/\s{2,}/).slice(1, -1)) tabs.push({ label: t.replace(/\s*✔$/, '').trim(), done: /✔$/.test(t) });
  const qLines: string[] = [];
  let i = 0;
  while (i < body.length && !OPT.test(body[i]!)) qLines.push(body[i++]!.trim());
  const opts: Array<QOption & { checked?: boolean }> = [];
  let multi = false, cursor = 1;
  for (; i < body.length; i++) {
    const l = body[i]!;
    if (/^\s*❯\s+(Next|Submit)\s*$/.test(l)) { cursor = opts.length + 1; continue; }
    if (/^\s*(Next|Submit)\s*$/.test(l)) continue;
    const m = OPT.exec(l);
    if (m) {
      if (/^\s*❯/.test(l)) cursor = opts.length + 1;
      const box = /^\[( |✔)\]\s+(.*)$/.exec(m[2]!);
      if (box) multi = true;
      opts.push({ label: (box ? box[2]! : m[2]!).trim(), checked: box ? box[1] === '✔' : undefined });
    } else if (opts.length && /^\s{4,}\S/.test(l)) {
      const o = opts[opts.length - 1]!; o.description = ((o.description ? o.description + ' ' : '') + l.trim());
    }
  }
  // 새 모양은 마지막 번호 줄이 늘 직접 입력이다 → 선택지 둘 + 직접 입력 = 적어도 세 줄. 두 줄이면 답 확인 화면(Submit answers · Cancel)이다
  if (opts.length < 3) return null;
  const other = opts.pop()!;
  const typed = /^Type something( else)?\.?$/.test(other.label) ? undefined : other.label;
  for (const o of opts) if (o.description === o.label) delete o.description;   // 설명이 없으면 claude 가 이름을 한 번 더 적는다
  return { tabs, question: qLines.join(' '), multiSelect: multi, options: opts, typed, cursor, hasOther: true };
}

export interface ChoiceScreen {
  /** 질문이 여럿이거나 여럿 고르기면 탭 줄이 있다. done = 답을 고른 것(☒) */
  tabs: Array<{ label: string; done: boolean }>;
  question: string;
  multiSelect: boolean;
  options: Array<QOption & { checked?: boolean }>;
  /** 「Type something」 줄에 이미 친 글 */
  typed?: string;
  /** 커서 줄(1부터): 선택지 1..n, 직접 입력 n+1, Next/Submit n+2. 숫자 키는 커서를 안 옮긴다 */
  cursor: number;
  /** 직접 입력 줄이 있나. 미리보기가 붙은 질문(오른쪽 상자)에는 없고 「n 으로 메모」가 대신 있다 */
  hasOther: boolean;
  /** 미리보기 상자: 지금 커서가 있는 선택지의 것 */
  preview?: string;
}

/**
 * 지금 화면에 떠 있는 질문 하나를 읽는다. 내용은 대본이 아니라 화면에서 읽는다
 * — 대본에는 답을 받은 뒤에야 적히는 때가 있다(질문 셋짜리가 50초 넘게 안 적혔다, 10/30).
 */
export function parseChoice(screen: string): ChoiceScreen | null {
  return parseChoiceOld(screen) ?? parseChoiceNew(screen);
}
function parseChoiceOld(screen: string): ChoiceScreen | null {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, ''));
  // 아래에서 「Chat about this」 위의 구분선을 찾고, 그 위가 질문 몸통
  let chat = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*(?:\d+\.\s+)?Chat about this/.test(lines[i]!)) { chat = i; break; }
  if (chat < 0) return null;
  let end = chat - 1;
  while (end >= 0 && !RULE.test(lines[end]!)) end--;
  // 위로: 탭 줄(← … →) 또는 머리 줄( ☐ 머리) 까지
  let head = -1;
  for (let i = end - 1; i >= 0 && i > end - 80; i--) {
    if (/^\s*←\s.*→\s*$/.test(lines[i]!) || /^\s*[☐☒✔]\s+\S/.test(lines[i]!)) { head = i; break; }
    if (RULE.test(lines[i]!)) break;
  }
  if (head < 0) return null;
  const tabs: ChoiceScreen['tabs'] = [];
  const hl = lines[head]!;
  if (/←/.test(hl)) {
    for (const m of hl.replace(/^\s*←|→\s*$/g, '').matchAll(/([☐☒])\s+(.+?)(?=\s{2,}|$)/g)) tabs.push({ label: m[2]!.trim(), done: m[1] === '☒' });
  } else {
    const m = /^\s*([☐☒✔])\s+(.+)$/.exec(hl); if (m) tabs.push({ label: m[2]!.trim(), done: m[1] === '☒' });
  }
  // 미리보기 상자(오른쪽)를 떼어 낸다: 선택지 줄 뒤에 붙은 ┌│└ 부터, 상자만 있는 줄은 통째로
  const raw = lines.slice(head + 1, end);
  const hasPreview = raw.some((l) => /\S\s{2,}┌─/.test(l)) || /Notes: press n/i.test(raw.join('\n'));
  let preview: string[] = [];
  const body: string[] = [];
  for (const l of raw) {
    if (!l.trim() || /^\s*Notes: press n/i.test(l)) continue;
    const q = /^│\s?(.*)$/.exec(l);                       // 질문 글: 줄 앞 │
    if (q && !hasPreview) { body.push(q[1]!); continue; }
    if (q && /^│ /.test(l) && !/[┌└│]\s*$/.test(l)) { body.push(q[1]!); continue; }
    if (hasPreview && /^\s*[┌│└]/.test(l)) { preview.push(l.trim().replace(/^[│┌└]\s?|\s?[│┐┘]$/g, '').replace(/[─]{3,}/g, '').trimEnd()); continue; }   // 상자만 있는 줄
    const m = /^(.*?\S)?(\s{2,})([┌│└].*)$/.exec(l);
    if (hasPreview && m && /[┌│└]/.test(m[3]!.charAt(0))) {
      preview.push(m[3]!.replace(/^[│┌└]\s?|\s?[│┐┘]$/g, '').replace(/[─]{3,}/g, '').trimEnd());
      if (m[1]?.trim()) body.push(m[1]!);
      continue;
    }
    body.push(l);
  }
  preview = preview.filter((x) => x.replace(/[\s┌┐└┘│─]/g, ''));
  const qLines: string[] = [];
  let i = 0;
  while (i < body.length && !OPT.test(body[i]!)) qLines.push(body[i++]!.trim());
  const opts: Array<QOption & { checked?: boolean }> = [];
  let multi = false, cursor = 1;
  for (; i < body.length; i++) {
    const m = OPT.exec(body[i]!);
    if (/^\s*❯\s*(Next|Submit)\s*$/.test(body[i]!)) cursor = opts.length + 1;
    if (m) {
      if (/^\s*❯/.test(body[i]!)) cursor = opts.length + 1;
      const box = /^\[( |✔)\]\s+(.*)$/.exec(m[2]!);
      if (box) multi = true;
      opts.push({ label: (box ? box[2]! : m[2]!).trim(), checked: box ? box[1] === '✔' : undefined });
    } else if (opts.length && hasPreview && /^\s{3,}\S/.test(body[i]!)) {
      const o = opts[opts.length - 1]!; o.label += ' ' + body[i]!.trim();   // 미리보기 질문은 긴 이름이 다음 줄로 꺾인다
    } else if (opts.length && /^\s{4,}\S/.test(body[i]!) && !/^\s*(Next|Submit)\s*$/.test(body[i]!)) {
      const o = opts[opts.length - 1]!; o.description = ((o.description ? o.description + ' ' : '') + body[i]!.trim());
    }
  }
  if (opts.length < 2) return null;
  // 마지막 번호 줄은 「Type something」(직접 입력) 줄이다. 미리보기 질문에는 없다
  let typed: string | undefined;
  if (!hasPreview) { const other = opts.pop()!; typed = /^Type something\.?$/.test(other.label) ? undefined : other.label; }
  return { tabs, question: qLines.join(' '), multiSelect: multi, options: opts, typed, cursor, hasOther: !hasPreview,
    preview: preview.length ? preview.join('\n').replace(/^\n+|\n+$/g, '') : undefined };
}

/** 탭 줄 원문(색 코드 포함, capture-pane -e)에서 지금 질문 번호. 배경색이 칠해진 칸이 지금 것 */
export function currentTab(escLine: string): number {
  // 새 모양: 「Ask  머리 ✔  [반전] 머리 [끝]  Submit」 — 반전(7) 앞에 있는 탭 수
  const inv = /\x1b\[(?:\d+;)*7m/.exec(escLine);
  if (inv && /Ask/.test(escLine)) {
    const before = escLine.slice(0, inv.index).replace(/\x1b\[[0-9;]*m/g, '').replace(/^\s*Ask\s*/, '').trim();
    return before ? before.split(/\s{2,}/).length : 0;
  }
  const parts = escLine.split(/(?=\x1b\[48;5;\d+m)/);
  if (parts.length < 2) return 0;
  const before = parts[0]!.replace(/\x1b\[[0-9;]*m/g, '');
  return (before.match(/[☐☒]/g) ?? []).length;
}

/** 색 코드가 든 화면 전체(capture-pane -e)에서 탭 줄을 찾아 지금 질문 번호를 준다. 탭 줄이 없으면 0 */
export function currentTabOf(escScreen: string): number {
  const lines = escScreen.split('\n');
  for (let i = lines.length - 1; i >= 0 && i > lines.length - 60; i--) {
    const plain = lines[i]!.replace(/\x1b\[[0-9;]*m/g, '');
    if (/^\s*←\s.*→\s*$/.test(plain) || NEW_TABS.test(plain.replace(/\s+$/, ''))) return currentTab(lines[i]!);
  }
  return 0;
}

/** 번호 메뉴: 화면 끝 번호 줄 묶음(1부터 이어진 것) 가운데 하나에 커서가 있어야 한다 */
export function parseMenu(lines: string[]): { title: string; body: string; options: MenuOption[] } | null {
  // 아래에서 위로: 마지막 번호 줄부터 1번까지 거슬러 올라간다. 사이의 들여 쓴 줄(설명)은 건너뛴다
  let i = lines.length - 1;
  while (i >= 0 && !OPT.test(lines[i]!)) i--;
  if (i < 0) return null;
  const found: Array<{ i: number; n: number; label: string; cursor: boolean }> = [];
  let want = Number(OPT.exec(lines[i]!)![1]);
  for (; i >= 0; i--) {
    const m = OPT.exec(lines[i]!);
    if (m && Number(m[1]) === want) {
      found.unshift({ i, n: want, label: m[2]!, cursor: /^\s*❯/.test(lines[i]!) });
      if (want === 1) break;
      want--;
      continue;
    }
    if (m) return null;                                  // 번호가 끊겼다
    if (RULE.test(lines[i]!) || /^\s{3,}\S/.test(lines[i]!)) continue;   // 설명 · 구분선
    return null;                                         // 1번에 닿기 전에 다른 글
  }
  if (found.length < 2 || found[0]!.n !== 1 || !found.some((f) => f.cursor)) return null;
  // 제목: 1번 위의 글 줄들(폭이 좁으면 claude 가 여러 줄로 꺾는다). 본문: 그 위 구분선 너머, 실선(─ · ▔)이 나올 때까지
  let t = found[0]!.i - 1;
  while (t >= 0 && (RULE.test(lines[t]!) || !lines[t]!.trim())) t--;
  const titleLines: string[] = [];
  for (; t >= 0 && lines[t]!.trim() && !RULE.test(lines[t]!) && !/^\s*❯\s/.test(lines[t]!) && titleLines.length < 4; t--) titleLines.unshift(clean(lines[t]!));
  const title = titleLines.join(' ');
  const body: string[] = [];
  let b0 = t;
  while (b0 >= 0 && (RULE.test(lines[b0]!) || !lines[b0]!.trim())) b0--;   // 제목 바로 위 구분선(계획 상자 아래 테두리)은 넘는다
  if (b0 === t) b0 = -1;                                                    // 구분선이 없으면 본문 없음(제목이 위 대화에 붙어 있다)
  for (let b = b0; b >= 0 && body.length < 40; b--) {
    const l = lines[b]!;
    if (/^\s*[─━▔]{8,}\s*$/.test(l)) break;
    if (/^\s*❯\s/.test(l)) break;                         // 내가 친 말 = 질문 화면 밖
    if (/^\s*[╌]{8,}\s*$/.test(l) || !l.trim()) continue;
    body.unshift(clean(l));
  }
  return { title, body: body.join('\n').slice(-2000), options: found.map((f) => ({ n: f.n, label: clean(f.label) })) };
}

function clean(l: string): string {
  return l.replace(/^[\s│╭╰╮╯]+|[\s│╭╰╮╯]+$/g, '');
}

/**
 * 번호 없는 고르기(「Enter to confirm」): 새 MCP 서버 쓰기 · 폴더 믿기 같은 것.
 *   New MCP server found in this project: demo
 *   …
 *     Use this MCP server
 *   ❯ Continue without using this MCP server
 *   Enter to confirm · Esc to cancel
 * 선택지는 커서(❯) 줄의 글이 시작하는 칸과 같은 칸에서 시작하는 줄들이다. 답은 ↑↓ 로 옮기고 엔터.
 */
export function parseSelect(lines: string[]): { title: string; body: string; options: MenuOption[]; cursor: number } | null {
  let foot = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) if (/Enter to confirm/i.test(lines[i]!)) { foot = i; break; }
  if (foot < 0) return null;
  const cur = lines.slice(0, foot).map((l, i) => ({ l, i })).reverse().find((x) => /^\s*❯\s+\S/.test(x.l));
  if (!cur) return null;
  const col = cur.l.indexOf('❯') + (/^\s*❯(\s+)/.exec(cur.l)![1]!.length) + 1;
  const isOpt = (l: string) => /^\s*❯\s/.test(l) || (l.length > col && /^\s+$/.test(l.slice(0, col)) && l[col] !== ' ');
  let a = foot - 1; while (a >= 0 && !isOpt(lines[a]!)) a--;
  const opts: string[] = []; let i = a;
  for (; i >= 0 && isOpt(lines[i]!); i--) opts.unshift(lines[i]!.replace(/^\s*❯?\s*/, '').trim());
  if (opts.length < 2) return null;
  const ci = opts.findIndex((_, k) => /^\s*❯/.test(lines[i + 1 + k]!));
  const head: string[] = [];
  for (let t = i; t >= 0 && head.length < 8; t--) { const l = lines[t]!; if (!l.trim() || RULE.test(l) || /^\s*❯\s/.test(l)) break; head.unshift(clean(l)); }
  return { title: head[0] ?? '', body: head.slice(1).join(' '), options: opts.map((label, k) => ({ n: k + 1, label })), cursor: ci + 1 };
}

/** classify 가 trust · 「Do you want to」 를 본 뒤에 부른다. 막힌 화면이 아니면 null */
export function screenAsk(screen: string, blocked: boolean): ScreenAsk | null {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const tail = lines.slice(-40);
  const tailS = tail.join('\n');
  if (/esc to interrupt/i.test(tail.slice(-8).join('\n'))) return null;   // 일하는 중
  if (isChoiceScreen(tailS)) { const c = parseChoice(lines.slice(-60).join('\n')); if (c) return { kind: 'choice', ...c }; }
  // 답 확인 화면(새 모양)의 탭 줄 · 안내 줄은 메뉴 제목에 섞지 않는다
  const menu = parseMenu(tail.filter((l) => !/^\s*(Enter to|ctrl\+g|Esc to|shift\+tab to approve)/i.test(l) && !NEW_TABS.test(l) && !NEW_FOOT.test(l)));
  if (menu) return { kind: 'menu', ...menu };
  const sel = parseSelect(tail);
  if (sel) return { kind: 'menu', ...sel, select: true };
  if (blocked) return { kind: 'keys', screen: lines.slice(-20).join('\n') };
  return null;
}

export interface ChoiceAnswer { picks?: number[]; text?: string }
/** tmux 한 걸음: 키 하나(send-keys) 또는 글(send-keys -l) */
export type Step = { key: string } | { lit: string };

/**
 * 지금 질문 하나에 대한 답 → 키 순서. picks 는 0부터.
 * 여럿 고르기는 화면의 체크 상태(checked)에서 출발해 바뀌어야 할 것만 누른다.
 */
export function choiceSteps(q: { multiSelect: boolean; options: Array<{ checked?: boolean }>; cursor?: number; hasOther?: boolean }, a: ChoiceAnswer): Step[] {
  const s: Step[] = [];
  const n = q.options.length;
  const picks = [...new Set((a.picks ?? []).filter((p) => Number.isInteger(p) && p >= 0 && p < n))];
  const text = (a.text ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (!q.multiSelect) {
    if (text && q.hasOther !== false) return [{ key: String(n + 1) }, { lit: text }, { key: 'Enter' }];
    // 미리보기가 붙은 질문은 숫자가 커서만 옮긴다(미리보기를 바꾼다). 엔터로 고른다(jellog, 10/30)
    if (picks.length) return q.hasOther === false ? [{ key: String(picks[0]! + 1) }, { key: 'Enter' }] : [{ key: String(picks[0]! + 1) }];
    return [];
  }
  q.options.forEach((o, i) => { if (!!o.checked !== picks.includes(i)) s.push({ key: String(i + 1) }); });
  // 커서는 화면에서 읽은 줄에서 필요한 만큼만 옮긴다(↑ ↓ 는 끝에서 반대쪽으로 돌아간다 — 많이 누르면 「거절」에 닿는다)
  let at = q.cursor ?? 1;
  const go = (to: number) => { while (at < to) { s.push({ key: 'Down' }); at++; } while (at > to) { s.push({ key: 'Up' }); at--; } };
  if (text) { go(n + 1); s.push({ lit: text }); }
  go(n + 2);
  s.push({ key: 'Enter' });
  return s;
}

/** 키가 안 먹었을 때: 질문을 닫고(Esc) 글로 보낼 답 */
export function choiceText(q: { question: string; options: QOption[] }, a: ChoiceAnswer): string {
  const picked = (a.picks ?? []).map((p) => q.options[p]?.label).filter(Boolean) as string[];
  if (a.text?.trim()) picked.push(a.text.trim());
  return `- ${q.question} → ${picked.length ? picked.join(', ') : '(답 안 함)'}`;
}

/** 앱 키패드가 보낼 수 있는 키(그 밖은 받지 않는다) */
export const PAD_KEYS = new Set(['Escape', 'Enter', 'Tab', 'BTab', 'Up', 'Down', 'Left', 'Right', 'Space', 'BSpace',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);
