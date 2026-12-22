// 질문 화면 읽기 · 답 → 키 순서 — src/askscreen.ts 의 순수 함수만 찌른다(tmux · claude 를 띄우지 않는다).
// 화면 표본은 파서 머리말과 10/30 실측 기록(키 순서 · 화면 모양)에 맞춰 손으로 짠 것이다. 실제 캡처가 아니다:
// 실제 화면에는 오너의 대화가 들어 있어 공개 저장소에 둘 수 없다. claude 화면 모양이 바뀌면 여기 표본부터 고친다.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseChoice, parseMenu, parseSelect, screenAsk, choiceSteps, choiceText, currentTab, currentTabOf, isReviewScreen, isChoiceScreen, PAD_KEYS } =
  await import('../../src/askscreen.ts');

const RULE = '─'.repeat(60);
const FOOT = 'Enter to select · ↑/↓ to navigate · Esc to cancel';

// ── 객관식 화면 ────────────────────────────────────────────────
const single = [
  '⏺ 어느 쪽으로 갈지 정해 주세요.',
  RULE,
  ' ☐ 다음 작업',
  '',
  '다음으로 무엇을 진행할까요?',
  '',
  '❯ 1. 판 정리',
  '     가지를 main 에 합친다',
  '  2. 편의 기능',
  '     시안부터 만든다',
  '  3. Type something.',
  RULE,
  '  4. Chat about this',
  '',
  FOOT,
].join('\n');

test('choice: single question — question, options, descriptions, cursor', () => {
  assert.equal(isChoiceScreen(single), true);
  const c = parseChoice(single)!;
  assert.equal(c.question, '다음으로 무엇을 진행할까요?');
  assert.equal(c.multiSelect, false);
  assert.deepEqual(c.options.map((o) => o.label), ['판 정리', '편의 기능']);          // 「Type something」 줄은 선택지가 아니다
  assert.deepEqual(c.options.map((o) => o.description), ['가지를 main 에 합친다', '시안부터 만든다']);
  assert.equal(c.cursor, 1);
  assert.equal(c.hasOther, true);
  assert.equal(c.typed, undefined);
  assert.deepEqual(c.tabs, [{ label: '다음 작업', done: false }]);
});

const multi = [
  RULE,
  '←  ☒ 범위  ☐ 기능  ✔ Submit  →',
  '',
  '어떤 기능을 넣을까요?',
  '',
  '  1. [✔] 알림',
  '  2. [ ] 찾기',
  '❯ 3. [ ] 예약',
  '  4. [ ] 메모는 여기에',
  '  Next',
  RULE,
  '  5. Chat about this',
  '',
  FOOT,
].join('\n');

test('choice: multi-select — check state, tabs, typed text, cursor on the third row', () => {
  const c = parseChoice(multi)!;
  assert.equal(c.multiSelect, true);
  assert.deepEqual(c.options.map((o) => [o.label, o.checked]), [['알림', true], ['찾기', false], ['예약', false]]);
  assert.equal(c.typed, '메모는 여기에');                                         // 직접 입력 줄에 이미 친 글
  assert.equal(c.cursor, 3);
  assert.deepEqual(c.tabs, [{ label: '범위', done: true }, { label: '기능', done: false }]);
});

test('choice: cursor on Next is n+2', () => {
  const s = multi.replace('❯ 3. [ ] 예약', '  3. [ ] 예약').replace('  Next', '❯ Next');
  assert.equal(parseChoice(s)!.cursor, 5);   // 선택지 3 + 직접 입력 1 + Next
});

test('choice: a screen that is not a question is null', () => {
  assert.equal(parseChoice('⏺ 그냥 답입니다.\n' + RULE + '\n❯ \n' + RULE), null);
  assert.equal(isChoiceScreen('1. 하나\n2. 둘'), false);
});

const preview = [
  RULE,
  ' ☐ 배치',
  '',
  '어느 배치가 좋을까요?',
  '',
  '❯ 1. 두 칸                 ┌──────────────┐',
  '  2. 세 칸                 │ 목록 | 대화  │',
  '                           └──────────────┘',
  'Notes: press n to add notes',
  RULE,
  '  Chat about this',
  '',
  FOOT,
].join('\n');

test('choice: preview box on the right — no free-text row, preview text kept', () => {
  const c = parseChoice(preview)!;
  assert.deepEqual(c.options.map((o) => o.label), ['두 칸', '세 칸']);
  assert.equal(c.hasOther, false);                                                // 미리보기 질문에는 직접 입력이 없다
  assert.match(c.preview ?? '', /목록 \| 대화/);
});

// ── 번호 메뉴 · 번호 없는 고르기 ────────────────────────────────
const plan = [
  '⏺ 계획을 세웠습니다.',
  RULE,
  ' 1단계: 테스트를 쓴다',
  ' 2단계: 합친다',
  RULE,
  ' Would you like to proceed?',
  '',
  ' ❯ 1. Yes, and auto-accept edits',
  '   2. Yes, and manually approve edits',
  '   3. No, keep planning',
].join('\n').split('\n');

test('menu: plan approval — title, body above the rule, numbered options', () => {
  const m = parseMenu(plan)!;
  assert.equal(m.title, 'Would you like to proceed?');
  assert.equal(m.body, '1단계: 테스트를 쓴다\n2단계: 합친다');
  assert.deepEqual(m.options, [
    { n: 1, label: 'Yes, and auto-accept edits' }, { n: 2, label: 'Yes, and manually approve edits' }, { n: 3, label: 'No, keep planning' }]);
});

test('menu: numbered text without a cursor is prose, not a menu', () => {
  assert.equal(parseMenu(['다음 순서로 합니다.', '1. 하나', '2. 둘']), null);
  assert.equal(parseMenu(['❯ 2. 둘', '  3. 셋']), null);                             // 1번이 없다
});

const mcp = [
  ' New MCP server found in this project: demo',
  ' MCP servers may execute code or access system resources.',
  '',
  '   Use this MCP server',
  ' ❯ Continue without using this MCP server',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n').split('\n').filter((l) => l.trim());

test('select: unnumbered choice with Enter to confirm — options by column, cursor row', () => {
  const s = parseSelect(mcp)!;
  assert.deepEqual(s.options.map((o) => o.label), ['Use this MCP server', 'Continue without using this MCP server']);
  assert.equal(s.cursor, 2);
  assert.match(s.title, /New MCP server found/);
});

// ── 화면 → 질문 종류 ────────────────────────────────────────────
test('screenAsk: working screen is never a question', () => {
  const busy = single + '\n  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt';
  assert.equal(screenAsk(busy, true), null);
});

test('screenAsk: choice, menu, select, and the keys escape hatch', () => {
  assert.equal(screenAsk(single, true)?.kind, 'choice');
  assert.equal(screenAsk(plan.join('\n'), true)?.kind, 'menu');
  const sel = screenAsk(mcp.join('\n'), true);
  assert.equal(sel?.kind, 'menu');
  assert.equal(sel?.kind === 'menu' && sel.select, true);
  const odd = '무언가 물어보는 화면\n  (y/n)';
  const k = screenAsk(odd, true);
  assert.equal(k?.kind, 'keys');                                                  // 막혔는데 모르는 모양 → 화면을 그대로
  assert.equal(screenAsk(odd, false), null);                                      // 안 막혔으면 질문이 아니다
});

// ── 답 → 키 순서(claude 2.1.314 에서 직접 눌러 맞춘 것, 10/30) ───
test('choiceSteps: single — a number picks and moves on', () => {
  const q = { multiSelect: false, options: [{}, {}, {}] };
  assert.deepEqual(choiceSteps(q, { picks: [1] }), [{ key: '2' }]);
  assert.deepEqual(choiceSteps(q, {}), []);
  assert.deepEqual(choiceSteps(q, { picks: [9] }), []);                           // 없는 번호는 버린다
});

test('choiceSteps: single — free text goes to row n+1, then the text, then Enter', () => {
  const q = { multiSelect: false, options: [{}, {}, {}] };
  assert.deepEqual(choiceSteps(q, { text: '다른 답\n둘째 줄' }), [{ key: '4' }, { lit: '다른 답 둘째 줄' }, { key: 'Enter' }]);
});

test('choiceSteps: single with a preview — the number only moves the cursor, Enter picks', () => {
  const q = { multiSelect: false, options: [{}, {}], hasOther: false };
  assert.deepEqual(choiceSteps(q, { picks: [1] }), [{ key: '2' }, { key: 'Enter' }]);
  assert.deepEqual(choiceSteps(q, { picks: [0], text: '메모' }), [{ key: '1' }, { key: 'Enter' }]);   // 직접 입력 줄이 없다
});

test('choiceSteps: multi — toggle only what differs, walk the cursor exactly to Next', () => {
  const q = { multiSelect: true, options: [{ checked: true }, { checked: false }, { checked: false }], cursor: 1 };
  // 1번은 이미 체크 → 끈다(안 골랐으므로), 3번 켠다. 커서 1 → Next(5) 까지 ↓ 네 번
  assert.deepEqual(choiceSteps(q, { picks: [2] }),
    [{ key: '1' }, { key: '3' }, { key: 'Down' }, { key: 'Down' }, { key: 'Down' }, { key: 'Down' }, { key: 'Enter' }]);
  // 이미 맞으면 숫자는 안 누른다
  assert.deepEqual(choiceSteps(q, { picks: [0] }).filter((s: any) => /^\d$/.test(s.key ?? '')), []);
});

test('choiceSteps: multi — never overshoots (wrapping past Next lands on a reject row)', () => {
  const q = { multiSelect: true, options: [{}, {}, {}], cursor: 5 };              // 커서가 이미 Next
  assert.deepEqual(choiceSteps(q, { picks: [] }), [{ key: 'Enter' }]);
  const up = choiceSteps({ ...q, cursor: 5 }, { picks: [], text: '메모' });
  assert.deepEqual(up, [{ key: 'Up' }, { lit: '메모' }, { key: 'Down' }, { key: 'Enter' }]);   // 직접 입력(4)로 올라갔다가 Next 로
});

test('choiceText: the fallback sentence when keys did not take', () => {
  const q = { question: '어느 쪽?', options: [{ label: '가' }, { label: '나' }] };
  assert.equal(choiceText(q, { picks: [1], text: ' 덧붙임 ' }), '- 어느 쪽? → 나, 덧붙임');
  assert.equal(choiceText(q, {}), '- 어느 쪽? → (답 안 함)');
});

test('currentTab: the tab with a background colour is the current question', () => {
  const esc = '\x1b[0m←  ☒ 범위  \x1b[48;5;237m☐ 기능\x1b[0m  ☐ 순서  →';
  assert.equal(currentTab(esc), 1);
  assert.equal(currentTab('←  ☐ 범위  ☐ 기능  →'), 0);                             // 색이 없으면 첫 질문
});

test('PAD_KEYS: only the keys the app keypad may send', () => {
  for (const k of ['Escape', 'Enter', 'Up', 'Down', '0', '9']) assert.equal(PAD_KEYS.has(k), true, k);
  for (const k of ['C-c', 'a', 'rm -rf', '10']) assert.equal(PAD_KEYS.has(k), false, k);
});

// ── 새 모양(claude 2.1.355, 실제 화면) ─────────────────────────
// 여기 화면과 키 순서는 12/22 사설 tmux 에서 실제로 눌러 본 것이다: 하나 고르기 숫자 = 고르고 다음,
// 직접 입력 = n+1 · 글 · 엔터, 여럿 고르기 숫자 = 체크, ↓ 로 Next 까지 가서 엔터, 답 확인 = 1.
import fs from 'node:fs';
const real = (name: string) => fs.readFileSync(new URL(`../fixtures/screens/${name}.txt`, import.meta.url), 'utf8');

test('new layout: one question — "Ask · header", wrapped question, descriptions', () => {
  const c = parseChoice(real('choice-one-question'))!;
  assert.deepEqual(c.tabs, [{ label: 'Color', done: false }]);
  assert.equal(c.question, 'Which color do you want for the very long title that wraps?');
  assert.deepEqual(c.options.map((o) => [o.label, o.description]), [['Red', 'warm'], ['Blue', 'cool']]);
  assert.equal(c.typed, undefined);
  assert.equal(isChoiceScreen(real('choice-one-question')), true);
});

test('new layout: typed text in the free-text row, cursor on that row', () => {
  const c = parseChoice(real('choice-multi-typed'))!;
  assert.deepEqual(c.options.map((o) => o.label), ['Salt', 'Sugar', 'Lemon']);     // 직접 입력 줄은 선택지가 아니다
  assert.equal(c.typed, 'Pepper');
  assert.equal(c.cursor, 4);
  assert.equal(c.options[0]!.description, undefined);                             // 설명이 없어 이름이 한 번 더 적힌 줄은 버린다
});

test('new layout: cursor on Next is n+2', () => {
  const s = real('choice-multi-typed').replace('❯ 4. [✔] Pepper', '  4. [✔] Pepper').replace(/\n(\s*)Next/, '\n  ❯    Next');
  assert.equal(parseChoice(s)!.cursor, 5);
});

test('new layout: parsed screen → the key sequences that were pressed for real', () => {
  const one = parseChoice(real('choice-single'))!;
  assert.deepEqual(choiceSteps(one, { picks: [0] }), [{ key: '1' }]);
  assert.deepEqual(choiceSteps(one, { text: 'Mango' }), [{ key: '3' }, { lit: 'Mango' }, { key: 'Enter' }]);
  const many = parseChoice(real('choice-multi'))!;                                // 아무것도 안 고른 화면, 커서 1
  assert.deepEqual(choiceSteps(many, { picks: [1], text: 'Pepper' }),
    [{ key: '2' }, { key: 'Down' }, { key: 'Down' }, { key: 'Down' }, { lit: 'Pepper' }, { key: 'Down' }, { key: 'Enter' }]);
  const checked = parseChoice(real('choice-multi-checked'))!;                     // Sugar 가 이미 체크
  assert.deepEqual(choiceSteps(checked, { picks: [1] }).filter((s: any) => /^\d$/.test(s.key ?? '')), []);
});

test('new layout: the review page is not a question; it is recognised for auto-submit', () => {
  assert.equal(parseChoice(real('choice-review')), null);
  assert.equal(isReviewScreen(real('choice-review')), true);
  assert.equal(isReviewScreen(real('choice-multi')), false);
  assert.equal(isReviewScreen(real('idle-after-reject')), false);
  assert.equal(isReviewScreen('Review your answers\n Ready to submit your answers?\n ❯ 1. Submit'), true);   // 옛 모양
});

test('new layout: ordinary screens are not choice screens', () => {
  for (const f of ['idle-after-reject', 'approve-bash', 'trust-folder']) {
    assert.equal(isChoiceScreen(real(f)), false, f);
    assert.equal(parseChoice(real(f)), null, f);
  }
  // 답 글에 탭 줄처럼 생긴 글이 있어도, 화면 끝이 질문 안내 줄이 아니면 아니다
  assert.equal(isChoiceScreen(RULE + '\n  Ask  Fruit   Extras   Submit\n  1. Apple\n  2. Pear\n' + RULE + '\n❯ \n' + RULE), false);
});

test('new layout: current tab is the one in reverse video (raw lines captured with -e)', () => {
  assert.equal(currentTab('  \x1b[1mAsk \x1b[7m Fruit \x1b[0m  Extras   Submit'), 0);
  assert.equal(currentTab('  \x1b[1mAsk  \x1b[0mFruit ✔  \x1b[1;7m Extras \x1b[0m  Submit'), 1);
  assert.equal(currentTab('  \x1b[1mAsk  \x1b[0mFruit ✔   Extras ✔  \x1b[1;7m Submit '), 2);
});

test('currentTabOf: finds the tab line in a whole coloured screen, either layout', () => {
  const neu = ['\x1b[2m' + RULE + '\x1b[0m', '  \x1b[1mAsk  \x1b[0mFruit ✔  \x1b[1;7m Extras \x1b[0m  Submit', '  Which extras?', '  ❯ 1. [ ] Ask later', '  esc to cancel'].join('\n');
  assert.equal(currentTabOf(neu), 1);                                             // 선택지에 「Ask」 가 있어도 탭 줄만 본다
  const old = ['\x1b[0m←  ☒ 범위  \x1b[48;5;237m☐ 기능\x1b[0m  ☐ 순서  →', ' 질문', ' 1. 가'].join('\n');
  assert.equal(currentTabOf(old), 1);
  assert.equal(currentTabOf('그냥 화면\n❯ '), 0);
});
