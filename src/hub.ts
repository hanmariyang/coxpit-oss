// 라이브 이벤트 팬아웃 — /ws 소켓과 오케스트레이터를 잇는 초경량 허브.
export interface Sink {
  send: (data: string) => void;
}

const sinks = new Set<Sink>();

export function addSink(s: Sink): void {
  sinks.add(s);
}
export function removeSink(s: Sink): void {
  sinks.delete(s);
}

/** 모든 구독 소켓에 JSON 이벤트 push. 개별 send 실패는 무시(끊긴 소켓). */
/** 글 속 짝 잃은 서로게이트(이모지를 slice 로 반 자른 것)를 U+FFFD 로. JSON.stringify 는 이걸 \ud83e 로 내보내고
 *  iOS JSONDecoder 는 「Missing low code point」로 응답 전체를 버린다 → 앱에서 대화 하나가 통째로 안 보였다(11/18).
 *  평범한 객체 · 배열만 따라 들어간다(Date · Buffer 는 그대로). */
export function wellFormed<T>(v: T): T {
  if (typeof v === 'string') return (v as unknown as { toWellFormed(): string }).toWellFormed() as unknown as T;
  if (Array.isArray(v)) return v.map(wellFormed) as unknown as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = wellFormed(x);
    return o as T;
  }
  return v;
}
export function broadcast(obj: unknown): void {
  const data = JSON.stringify(wellFormed(obj));
  for (const s of sinks) {
    try { s.send(data); } catch { /* dead socket */ }
  }
}
