// 화면 → 상태 — src/chatscreen.ts 의 순수 함수만 찌른다. 앱의 「작업 중 · 물어봄 · 쉼」 과 차오르는 답이 전부 여기서 나온다.
// 화면 아래쪽 틀(입력 상자 · 모드 줄 · 스피너 줄)은 12/22 실제 claude 화면에서 본 모양이고, 대화 글은 지어낸 것이다.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { classify, liveText, screenHints, blockingPrompt, tailOf, hashOf } = await import('../../src/chatscreen.ts');

const RULE = '─'.repeat(80);
const box = (typed = '') => [RULE, '❯ ' + typed, RULE];
const idle = [
  '❯ 현황을 알려 주세요',
  '',
  '⏺ 가지는 main 에 합쳤고 테스트는 통과했습니다.',
  '',
  '  남은 일은 판 번호를 올리는 것입니다.',
  '',
  ...box(),
  '  ⏵⏵ auto mode on (shift+tab to cycle)',
].join('\n');
const busy = [
  '❯ 테스트를 돌려 주세요',
  '',
  '⏺ 단위 테스트부터 돌리겠습니다.',
  '',
  '⏺ Bash(npm test)',
  '  ⎿  Running…',
  '',
  '✶ Leavening… (44s · ↓ 3.6k tokens)',
  '  ⎿  Tip: Use /btw to ask a side question without interrupting Claude',
  ...box(),
  '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
].join('\n');

// ── 상태 ────────────────────────────────────────────────────────
test('classify: a resting screen is idle', () => {
  assert.deepEqual(classify(idle), { state: 'idle', current: '' });
});

test('classify: "esc to interrupt" means running, and the running tool is what it is doing', () => {
  const c = classify(busy);
  assert.equal(c.state, 'run');
  assert.equal(c.current, 'Bash(npm test)');
  assert.equal(c.ask, undefined);
});

test('classify: with no tool on screen the spinner phrase is the current step', () => {
  const s = busy.replace('⏺ Bash(npm test)\n  ⎿  Running…\n', '');
  assert.equal(classify(s).current, 'Leavening…');
});

test('classify: a finished answer that mentions "esc to interrupt" far above is still idle', () => {
  // 판정은 화면 끝 25줄만 본다. 위쪽 대화에 그 글귀가 있어도 지금 상태가 아니다
  const s = '⏺ 작업 중에는 아래에 esc to interrupt 가 보입니다.\n' + Array(30).fill('  설명 줄').join('\n') + '\n' + idle;
  assert.equal(classify(s).state, 'idle');
});

test('classify: trust-this-folder prompt', () => {
  const s = [' Do you trust the files in this folder?', '', ' ❯ 1. Yes, proceed', '   2. No, exit', '', ' Enter to confirm · Esc to cancel'].join('\n');
  const c = classify(s);
  assert.equal(c.state, 'ask');
  assert.equal(c.ask?.kind, 'trust');
  assert.equal(c.ask?.id, 'tmux-trust');
});

const approve = [
  '⏺ Bash(rm -rf build)',
  '╭──────────────────────────────────────────────╮',
  '│ Bash command                                 │',
  '│   rm -rf build                               │',
  '╰──────────────────────────────────────────────╯',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. No, and tell Claude what to do differently',
].join('\n');

test('classify: permission prompt — the command box becomes the summary, id is stable', () => {
  const a = classify(approve), b = classify(approve);
  assert.equal(a.state, 'ask');
  assert.equal(a.ask?.kind, 'approve');
  assert.match(a.ask?.summary ?? '', /rm -rf build/);
  assert.match(a.ask?.summary ?? '', /Do you want to proceed\?$/);
  assert.equal(a.ask?.id, b.ask?.id);                                             // 같은 화면은 같은 질문(앱이 카드를 다시 만들지 않게)
  const other = classify(approve.replaceAll('rm -rf build', 'git push'));
  assert.notEqual(other.ask?.id, a.ask?.id);
});

test('classify: a question in prose without "1. Yes" is not a prompt', () => {
  const s = idle.replace('남은 일은 판 번호를 올리는 것입니다.', 'Do you want to proceed? 라고 물으면 답해 주세요.');
  assert.equal(classify(s).state, 'idle');
});

test('classify: AskUserQuestion screen is a choice ask with the parsed question', () => {
  const s = [RULE, ' ☐ 다음', '', '무엇을 할까요?', '', '❯ 1. 가', '  2. 나', '  3. Type something.', RULE, '  4. Chat about this', '',
    'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n');
  const c = classify(s);
  assert.equal(c.state, 'ask');
  assert.equal(c.ask?.kind, 'choice');
  assert.equal(c.ask?.question, '무엇을 할까요?');
  assert.deepEqual(c.ask?.choices?.map((o: { label: string }) => o.label), ['가', '나']);
  assert.match(c.ask?.id ?? '', /^q-[0-9a-f]{16}$/);
});

// ── 보내기를 막는 화면 ──────────────────────────────────────────
test('blockingPrompt: trust and confirm screens block sending, a normal screen does not', () => {
  assert.equal(blockingPrompt(' Do you trust the files in this folder?\n Enter to confirm'), '폴더 믿기');
  assert.equal(blockingPrompt(approve), '확인');
  assert.equal(blockingPrompt(idle), null);
  assert.equal(blockingPrompt(busy), null);
});

// ── 차오르는 답 ─────────────────────────────────────────────────
test('liveText: only what claude wrote after my last message — no tools, no status lines', () => {
  assert.equal(liveText(busy), '단위 테스트부터 돌리겠습니다.');
});

test('liveText: prose blocks keep their continuation lines and are joined', () => {
  assert.equal(liveText(idle), '가지는 main 에 합쳤고 테스트는 통과했습니다.\n\n남은 일은 판 번호를 올리는 것입니다.');
});

test('liveText: nothing before I have said anything', () => {
  assert.equal(liveText(['⏺ 안녕하세요.', ...box()].join('\n')), '');
});

test('liveText: a tool block with output is dropped even when its head looks like prose', () => {
  const s = ['❯ 해 줘', '', '⏺ 파일을 읽는 중 · 3s', '⏺ Read(src/chat.ts)', '  ⎿  Read 120 lines', '⏺ 다 읽었습니다.', ...box()].join('\n');
  assert.equal(liveText(s), '다 읽었습니다.');
});

// ── 갈래 손잡이 · 잔일 ──────────────────────────────────────────
test('screenHints: the last answer lines on screen, newest first, tool lines skipped', () => {
  const s = ['⏺ 첫째 답은 이렇게 시작합니다 그리고 길게 이어집니다', '⏺ Bash(ls -la /tmp/somewhere)', '⏺ 짧다', '⏺ 둘째 답도 열두 자는 넘깁니다'].join('\n');
  assert.deepEqual(screenHints(s), ['둘째 답도 열두 자는 넘깁니다', '첫째 답은 이렇게 시작합니다 그리고 길게 이어집니다']);
  assert.equal(screenHints('⏺ ' + '가'.repeat(100))[0]!.length, 40);               // 앞 40자만
});

test('tailOf / hashOf', () => {
  assert.equal(tailOf('a  \n\n b\n\nc   \n', 2), ' b\nc');
  assert.match(hashOf('x'), /^[0-9a-f]{16}$/);
  assert.equal(hashOf('x'), hashOf('x'));
  assert.notEqual(hashOf('x'), hashOf('y'));
});

// ── 입력 상자가 열려 있으면 질문 화면이 아니다 ───────────────────
const { inputOpen } = await import('../../src/chatscreen.ts');

test('inputOpen: the input box at the bottom, with or without a draft, also while working', () => {
  assert.equal(inputOpen(idle), true);
  assert.equal(inputOpen(busy), true);
  assert.equal(inputOpen([...box('치는 중인 글'), '  둘째 줄', RULE, '  ⏵⏵ auto mode on'].join('\n')), false);   // 상자 모양이 깨진 화면
  assert.equal(inputOpen(['⏺ 답', RULE, '❯ 첫 줄', '  둘째 줄', '  셋째 줄', RULE, '  ⏸ manual mode on · ? for shortcuts'].join('\n')), true);
});

test('inputOpen: a prompt screen has no input box — "❯ 1. Yes" is a menu cursor', () => {
  assert.equal(inputOpen(approve), false);
  assert.equal(inputOpen([RULE, '❯ 1. Yes', '  2. No', RULE, ' esc to cancel'].join('\n')), false);
  assert.equal(inputOpen('⏺ 답만 있는 화면'), false);
});

test('an answer that quotes prompt wording does not block sending or raise a keys card', () => {
  // 질문 화면을 설명하는 답(이 저장소를 고치는 대화에서 흔하다). 입력 상자가 열려 있으니 쉬는 화면이다
  for (const quote of ['Do you want to proceed? 라고 물으면 1번을 누릅니다.', '화면 끝에 Enter to confirm · Esc to cancel 이 보입니다.', '커서는 ❯ 1. Yes 에 있습니다.']) {
    const s = idle.replace('남은 일은 판 번호를 올리는 것입니다.', quote);
    assert.equal(blockingPrompt(s), null, quote);
    assert.deepEqual(classify(s), { state: 'idle', current: '' }, quote);
  }
});

test('the same wording with no input box is still a blocked screen (keys escape hatch)', () => {
  const s = ['무언가를 확인하는 처음 보는 화면', ' 계속하려면 Enter to confirm · Esc to cancel'].join('\n');
  assert.equal(blockingPrompt(s), '확인');
  assert.equal(classify(s).ask?.kind, 'keys');
});

// ── 실제 화면(claude 2.1.355, 12/22 사설 tmux 에서 받은 것) ─────
import fs from 'node:fs';
const real = (name: string) => fs.readFileSync(new URL(`../fixtures/screens/${name}.txt`, import.meta.url), 'utf8');

test('real: trust-this-folder', () => {
  const c = classify(real('trust-folder'));
  assert.equal(c.state, 'ask');
  assert.equal(c.ask?.kind, 'trust');
  assert.equal(blockingPrompt(real('trust-folder')), '폴더 믿기');
});

test('real: Bash permission prompt', () => {
  const c = classify(real('approve-bash'));
  assert.equal(c.state, 'ask');
  assert.equal(c.ask?.kind, 'approve');
  assert.match(c.ask?.summary ?? '', /touch probe\.txt/);
  assert.equal(inputOpen(real('approve-bash')), false);
  assert.equal(blockingPrompt(real('approve-bash')), '확인');
});

test('real: back to the input box after rejecting — idle, sending allowed', () => {
  const s = real('idle-after-reject');
  assert.deepEqual(classify(s), { state: 'idle', current: '' });
  assert.equal(inputOpen(s), true);
  assert.equal(blockingPrompt(s), null);
});

test('real: AskUserQuestion in 2.1.355 — single select with a second question waiting', () => {
  const c = classify(real('choice-single'));
  assert.equal(c.state, 'ask');
  assert.equal(c.ask?.kind, 'choice');
  assert.equal(c.ask?.question, 'Which fruit?');
  assert.equal(c.ask?.multiSelect, false);
  assert.deepEqual(c.ask?.choices, [{ label: 'Apple', description: 'red', checked: undefined }, { label: 'Pear', description: 'green', checked: undefined }]);
  assert.deepEqual(c.ask?.tabs, [{ label: 'Fruit', done: false }, { label: 'Extras', done: false }]);
  assert.equal(c.ask?.hasOther, true);
});

test('real: AskUserQuestion in 2.1.355 — multi select keeps the check state, id stays the same while toggling', () => {
  const a = classify(real('choice-multi')), b = classify(real('choice-multi-checked'));
  assert.equal(a.ask?.multiSelect, true);
  assert.deepEqual(b.ask?.choices?.map((o: { label: string; checked?: boolean }) => [o.label, o.checked]), [['Salt', false], ['Sugar', true], ['Lemon', false]]);
  assert.deepEqual(a.ask?.tabs, [{ label: 'Fruit', done: true }, { label: 'Extras', done: false }]);
  assert.deepEqual(b.ask?.tabs, [{ label: 'Fruit', done: true }, { label: 'Extras', done: true }]);   // 하나라도 체크하면 claude 가 그 탭에 ✔ 를 단다
  assert.equal(a.ask?.id, b.ask?.id);                                             // 체크만 바뀐 것은 같은 질문이다(카드를 새로 만들지 않는다)
});

test('real: AskUserQuestion in 2.1.355 — the review page is a two-row menu', () => {
  const c = classify(real('choice-review'));
  assert.equal(c.ask?.kind, 'menu');
  assert.deepEqual(c.ask?.options, [{ n: 1, label: 'Submit answers' }, { n: 2, label: 'Cancel' }]);
  assert.doesNotMatch(c.ask?.title ?? '', /Ask\s+Fruit/);                         // 탭 줄은 제목에 섞이지 않는다
});
