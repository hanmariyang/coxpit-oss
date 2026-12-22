// 대본 → 턴 — claude 대본(jsonl) 줄 묶음을 앱이 그리는 대화 턴으로 바꾼다.
// 순수 함수만 둔다(파일 · DB 없음). chat.ts 의 readTurns 가 줄을 읽어 넘기고, test/unit/chatturns.test.ts 가 줄 표본으로 찌른다.
import type { Turn } from './chat';

/** 대화 기록 — claude 의 jsonl 이 정본. 여기 오는 줄은 chat.ts 의 slimRow 가 가볍게 한 것 */
export type Row = { type?: string; uuid?: string; parentUuid?: string | null; logicalParentUuid?: string | null; timestamp?: string; isMeta?: boolean; isCompactSummary?: boolean; isSidechain?: boolean; message?: { content?: unknown } };

/** 도구 입력을 한 줄로(앱의 「명령 n개 실행 · 펼치기」와 권한 카드). 비밀이 섞일 수 있는 긴 값은 자른다. */
export function summarize(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? '';
  return String(s).replace(/\s+/g, ' ').slice(0, 300) || name;
}

export function todoKey(text: string): string { return text.replace(/\s+/g, ' ').trim().slice(0, 200); }
/** 대본 줄 → 턴. hint 는 맥 화면에 떠 있는 답 글귀(지금 갈래를 고르는 손잡이) */
export function turnsFromRows(rows: Row[], max = 300, hint?: string[]): Turn[] {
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

/** 바뀐 데부터 보낼 때 그 앞의 마지막 답부터 다시 보낸다.
 *  폰이 잠든 사이 끝난 답을 못 받으면, 다음 말이 오갈 때 「그 뒤만」 받아 앞 답이 「도구 1번」으로 영영 남았다(11/18 오너). */
export function backToAnswer(turns: Turn[], from: number): number {
  let i = Math.min(from, turns.length);
  while (i > 0 && turns[i - 1]!.role !== 'assistant') i--;
  return i > 0 ? i - 1 : 0;
}

/** 끝남 알림 한 줄: 「할 일 n · 링크 m · 첫 문장」(상자 선 · 마크다운 뺌). 알림만 보고 열지 말지 정하게 */
export function doneLine(full: string): string {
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
