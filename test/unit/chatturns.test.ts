// 대본 → 턴 — src/chatturns.ts 의 순수 함수만 찌른다. 줄 표본은 chat.ts 의 slimRow 가 남기는 모양 그대로 짠 것이다.
// 여기 있는 사례는 전부 실제로 겪은 것이다(주석의 날짜). 고칠 때 옛 사례가 다시 깨지는지 본다.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { turnsFromRows, backToAnswer, todoKey, doneLine, summarize } = await import('../../src/chatturns.ts');

let n = 0;
const ts = () => new Date(Date.UTC(2026, 11, 22, 0, 0, n++)).toISOString();
const user = (uuid: string, parent: string | null, text: unknown, extra: object = {}) =>
  ({ type: 'user', uuid, parentUuid: parent, timestamp: ts(), message: { content: text }, ...extra });
const asst = (uuid: string, parent: string | null, content: unknown[], extra: object = {}) =>
  ({ type: 'assistant', uuid, parentUuid: parent, timestamp: ts(), message: { content }, ...extra });
const text = (t: string) => ({ type: 'text', text: t });
const tool = (name: string, input: object) => ({ type: 'tool_use', id: 't', name, input });

test('turns: one answer written as several rows becomes one turn; final = text after the last tool', () => {
  const rows = [
    user('u1', null, '테스트 돌려 줘'),
    asst('a1', 'u1', [text('돌리겠습니다.')]),
    asst('a2', 'a1', [tool('Bash', { command: 'npm   test' })]),
    user('r1', 'a2', [{ type: 'tool_result', tool_use_id: 't' }]),               // 도구 결과는 사람의 말이 아니다
    asst('a3', 'r1', [text('30개 통과했습니다.')]),
  ];
  const t = turnsFromRows(rows);
  assert.equal(t.length, 2);
  assert.deepEqual([t[0]!.role, t[0]!.text], ['user', '테스트 돌려 줘']);
  assert.equal(t[1]!.text, '돌리겠습니다.\n\n30개 통과했습니다.');
  assert.equal(t[1]!.final, '30개 통과했습니다.');                               // 도구 앞 글은 중간 안내였다
  assert.deepEqual(t[1]!.tools, [{ name: 'Bash', summary: 'npm test' }]);
  assert.equal(t[1]!.ts, Date.parse(rows[4]!.timestamp));                         // 답의 때 = 마지막 줄
});

test('turns: an answer with no tools is its own final', () => {
  const t = turnsFromRows([user('u1', null, '안녕'), asst('a1', 'u1', [text('안녕하세요.')])]);
  assert.equal(t[1]!.final, '안녕하세요.');
});

test('turns: meta rows, compact summaries and <system> text are not what the user said', () => {
  const rows = [
    user('u1', null, '진짜 말'),
    asst('a1', 'u1', [text('답')]),
    user('m1', 'a1', '메타 줄', { isMeta: true }),
    user('c1', 'm1', '이전 대화 요약…', { isCompactSummary: true }),               // 10/29: 요약이 내 말로 보였다
    user('s1', 'c1', '<local-command-stdout>ok</local-command-stdout>'),
    asst('a2', 's1', [text('이어서 답')]),
  ];
  const t = turnsFromRows(rows);
  assert.deepEqual(t.map((x: any) => x.role), ['user', 'assistant']);
  assert.equal(t[1]!.text, '답\n\n이어서 답');
});

test('turns: pasted_content wrapper is peeled off (claude 2.1.3xx multi-line paste)', () => {
  const raw = '아래를 봐 줘\n<pasted_content id="p1">\n첫 줄\n둘째 줄\n</pasted_content id="p1">';
  assert.equal(turnsFromRows([user('u1', null, raw)])[0]!.text, '아래를 봐 줘\n첫 줄\n둘째 줄');
});

test('turns: user content given as blocks keeps only the text', () => {
  const rows = [user('u1', null, [text('사진 봐 줘'), { type: 'image' }])];
  assert.equal(turnsFromRows(rows)[0]!.text, '사진 봐 줘');
});

test('turns: a compaction boundary is crossed through logicalParentUuid (10/30: only the last few turns showed)', () => {
  const rows = [
    user('u1', null, '압축 전 말'),
    asst('a1', 'u1', [text('압축 전 답')]),
    { type: 'system', subtype: 'compact_boundary', uuid: 'b1', parentUuid: null, logicalParentUuid: 'a1', timestamp: ts() },
    user('c1', 'b1', '요약…', { isCompactSummary: true }),
    user('u2', 'c1', '압축 뒤 말'),
    asst('a2', 'u2', [text('압축 뒤 답')]),
  ];
  assert.deepEqual(turnsFromRows(rows).map((x: any) => x.text), ['압축 전 말', '압축 전 답', '압축 뒤 말', '압축 뒤 답']);
});

test('turns: when the transcript forks, only the branch that ends at the newest row is shown', () => {
  const rows = [
    user('u1', null, '공통 말'),
    asst('a1', 'u1', [text('공통 답')]),
    user('x1', 'a1', '버려진 갈래의 말'),
    asst('x2', 'x1', [text('버려진 갈래의 답')]),
    user('y1', 'a1', '지금 갈래의 말'),
    asst('y2', 'y1', [text('지금 갈래의 답')]),
  ];
  assert.deepEqual(turnsFromRows(rows).map((x: any) => x.text), ['공통 말', '공통 답', '지금 갈래의 말', '지금 갈래의 답']);
});

test('turns: the answer on screen picks the branch, even if another branch was written later', () => {
  const rows = [
    user('u1', null, '공통 말'),
    asst('a1', 'u1', [text('공통 답')]),
    user('y1', 'a1', '화면에 떠 있는 갈래'),
    asst('y2', 'y1', [text('화면에 **보이는** 답 글귀입니다')]),
    user('x1', 'a1', '다른 곳에서 나중에 이어 쓴 갈래'),
    asst('x2', 'x1', [text('나중 갈래의 답')]),
  ];
  // 화면은 마크다운을 그려서 보인다 → 글귀를 맞출 때 ** 를 뺀다
  const t = turnsFromRows(rows, 300, ['화면에 보이는 답 글귀입니다']);
  assert.deepEqual(t.map((x: any) => x.text), ['공통 말', '공통 답', '화면에 떠 있는 갈래', '화면에 **보이는** 답 글귀입니다']);
});

test('turns: a screen hint that is an ancestor of the newest row does not cut the tail (11/01: last answer never arrived)', () => {
  const rows = [
    user('u1', null, '말'),
    asst('a1', 'u1', [text('중간 안내 글귀가 화면에 남아 있습니다')]),
    asst('a2', 'a1', [tool('Read', { file_path: '/tmp/a' })]),
    asst('a3', 'a2', [text('끝 보고입니다.')]),
  ];
  const t = turnsFromRows(rows, 300, ['중간 안내 글귀가 화면에 남아 있습니다']);
  assert.equal(t[1]!.final, '끝 보고입니다.');
});

test('turns: sidechain rows (subagents) are not the newest row; max keeps the tail', () => {
  const rows = [
    user('u1', null, '하나'), asst('a1', 'u1', [text('답 하나')]),
    user('u2', 'a1', '둘'), asst('a2', 'u2', [text('답 둘')]),
    asst('s1', null, [text('서브에이전트의 글')], { isSidechain: true }),
  ];
  assert.deepEqual(turnsFromRows(rows).map((x: any) => x.text), ['하나', '답 하나', '둘', '답 둘']);
  assert.deepEqual(turnsFromRows(rows, 2).map((x: any) => x.text), ['둘', '답 둘']);
});

test('turns: an empty transcript is no turns', () => {
  assert.deepEqual(turnsFromRows([]), []);
});

// ── 바뀐 데부터 보내기 ──────────────────────────────────────────
test('backToAnswer: resend from the last answer before the change (11/18: an answer stuck as "tool 1")', () => {
  const T = (role: string) => ({ role, text: '' });
  const turns = [T('user'), T('assistant'), T('user'), T('assistant'), T('user')];
  assert.equal(backToAnswer(turns as any, 4), 3);     // 바뀐 데가 4번이면 그 앞의 답(3번)부터
  assert.equal(backToAnswer(turns as any, 3), 1);     // 3번(답)이 바뀌면 그 앞 답(1번)부터
  assert.equal(backToAnswer(turns as any, 99), 3);    // 범위를 넘으면 끝에서
  assert.equal(backToAnswer(turns as any, 0), 0);
  assert.equal(backToAnswer([T('user'), T('user')] as any, 2), 0);                // 답이 없으면 처음부터
});

// ── 할 일 · 알림 한 줄 ──────────────────────────────────────────
test('todoKey: same shape as the app (single spaces, trimmed, 200 chars)', () => {
  assert.equal(todoKey('  폰에서   빌드\n41 깔기 '), '폰에서 빌드 41 깔기');
  assert.equal(todoKey('가'.repeat(300)).length, 200);
  assert.equal(todoKey('   '), '');
});

test('doneLine: "todo n · link m · first sentence"', () => {
  const full = ['빌드 41 을 올렸습니다.', '', '**오너 할 일**', '1. 업데이트하기', '2. 써 보기', '', '**링크**', '- 저장소: https://example.com/repo', '- 문서: `~/gcyang/notes/a.md`'].join('\n');
  assert.equal(doneLine(full), '할 일 2 · 링크 2 · 빌드 41 을 올렸습니다.');
});

test('doneLine: no sections → the first sentence; nothing at all → a fallback; capped at 200', () => {
  assert.equal(doneLine('# 끝\n`코드` 를 **고쳤습니다**.'), '끝 코드 를 고쳤습니다.');
  assert.equal(doneLine(''), '답이 왔어요');
  assert.equal(doneLine('가'.repeat(500)).length, 200);
});

test('summarize: the one line shown for a tool call', () => {
  assert.equal(summarize('Bash', { command: 'git   status\n--short' }), 'git status --short');
  assert.equal(summarize('Read', { file_path: '/tmp/a.txt' }), '/tmp/a.txt');
  assert.equal(summarize('TodoWrite', {}), 'TodoWrite');                          // 쓸 값이 없으면 도구 이름
  assert.equal(summarize('Bash', { command: 'x'.repeat(999) }).length, 300);
});
