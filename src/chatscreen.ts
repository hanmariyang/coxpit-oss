// 화면 읽기 — tmux 로 떠 온 claude 터미널 화면(글)에서 상태 · 질문 · 차오르는 답을 가려낸다.
// 순수 함수만 둔다(DB · tmux · 타이머 없음). chat.ts 가 폴링마다 부르고, test/unit/chatscreen.test.ts 가 화면 표본으로 찌른다.
import { createHash } from 'node:crypto';
import { screenAsk } from './askscreen';
import type { Ask, ChatState } from './chat';

/** 화면에 보이는 claude 답 줄(⏺ …) 몇 개 — 대본에서 지금 갈래를 고르는 손잡이 */
export function screenHints(screen: string): string[] {
  return screen.split('\n').filter((l) => /^\s*⏺\s+\S/.test(l)).map((l) => l.replace(/^\s*⏺\s+/, '').replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 12 && !/^(Bash|Read|Edit|Write|Update|Search|Grep|Glob)\(/.test(l)).slice(-3).reverse().map((l) => l.slice(0, 40));
}
export function hashOf(s: string): string { return createHash('sha1').update(s).digest('hex').slice(0, 16); }
export function tailOf(screen: string, n = 20): string { return screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).slice(-n).join('\n'); }

/**
 * 입력 상자가 열려 있나: 화면 끝이 「─── / ❯ 내 글 / ─── / 모드 줄」 이면 claude 는 내 말을 기다리거나 일하는 중이다.
 * 질문 화면(폴더 믿기 · 권한 · 객관식)은 입력 상자 **자리에** 뜬다 — 둘이 같이 보이지 않는다(claude 2.1.355 실측, test/fixtures/screens).
 * 이걸 안 보면 답 글에 「Do you want to proceed」 · 「Esc to cancel」 같은 글귀가 있을 때(질문 화면을 설명하는 답)
 * 쉬는 화면을 「입력 대기」로 잘못 알고 앱에 키 카드를 띄우고 보내기를 막았다.
 */
export function inputOpen(screen: string): boolean {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const rule = (l: string | undefined) => !!l && /^─{10,}$/.test(l.trim());
  let j = lines.length - 1;
  while (j >= 0 && j >= lines.length - 5 && !rule(lines[j])) j--;      // 아래 선: 그 밑엔 모드 줄 · 상태줄 몇 줄뿐
  if (j < 1 || !rule(lines[j])) return false;
  let i = j - 1;
  while (i >= 0 && i >= j - 13 && !rule(lines[i])) i--;                 // 위 선: 사이는 내가 치는 글(여러 줄일 수 있다)
  if (i < 0 || i === j - 1 || !rule(lines[i])) return false;
  const first = lines[i + 1]!;
  return /^❯(\s|$)/.test(first) && !/^❯\s*\d+\.\s/.test(first);       // 「❯ 1. Yes」 는 메뉴의 커서다
}

/** 화면으로 상태를 본다: 승인 질문 → ask, 「esc to interrupt」 → run, 그 밖 → idle */
export function classify(screen: string): { state: ChatState; ask?: Ask; current: string } {
  const lines = screen.split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim());
  const tail = lines.slice(-25).join('\n');
  const open = inputOpen(screen);
  // 처음 여는 폴더: 「이 폴더를 믿을까요?」
  if (!open && /trust this folder|Do you trust the files/i.test(tail) && /Enter to confirm/i.test(tail)) {
    return { state: 'ask', ask: { id: 'tmux-trust', kind: 'trust', tool: 'Trust', input: null, summary: 'Open Claude Code in this folder? It will be able to read, edit and run files here.', ts: Date.now() }, current: 'trust this folder?' };
  }
  const q = /Do you want to [^\n?]{0,80}\?/i.exec(tail);
  if (!open && q && /(^|\n)[^\S\n]*[❯>]?[^\S\n]*1\.[^\S\n]+Yes\b/.test(tail)) {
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

/** 화면에서 마지막 입력(❯ …) 아래, 아래쪽 상자 위의 글 — 작업 중에 차오르는 답 */
export function liveText(screen: string): string {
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

export function blockingPrompt(screen: string): string | null {
  if (inputOpen(screen)) return null;
  const tail = screen.split('\n').filter((x) => x.trim()).slice(-14).join('\n');
  if (/trust this folder|Do you trust the files|one you trust/i.test(tail)) return '폴더 믿기';
  if (/Do you want to (proceed|make this edit|create|run)|❯\s*1\.\s*Yes|Enter to confirm|Esc to cancel/i.test(tail)) return '확인';
  return null;
}
