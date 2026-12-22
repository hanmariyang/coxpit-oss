import { readFile, readdir, realpath, stat, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve as presolve, dirname as pdirname, join as pjoin, sep as psep } from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import Fastify, { LogController, type FastifyInstance, type FastifyReply } from 'fastify';
import websocket from '@fastify/websocket';
import { eq, inArray, and, like, desc, asc, sql } from 'drizzle-orm';
import { authGate } from './auth';
import { wellFormed } from './hub';
import { loginPageHTML } from './login';
import {
  authMode, authIsOpen, verifyKey, storeKey, clearStored, isExposedBind, signSession, SESSION_COOKIE,
  clientKey, rateCheck, rateFail, rateReset, setupAllowed,
  captureKey, captureKeyIsFixed, rotateCaptureKey, verifyCaptureKey,
} from './authkey';
import { config, runtime, tailscaleIp } from './config';
import { readSettings, writeSettings } from './settings';
import { readOpenTabs, writeOpenTabs, sanitizeOpenTabs } from './uistate';
import { db } from './db';
import { machines, repos, tasks, agentRuns, agentEvents, designCaptures, shareLinks, taskGroups, secrets } from './db/schema';
import { BOOKMARKLET_JS } from './design';
import { runShellOn, shq } from './exec';
import { setTodo, searchChats, recentClaude, deleteChat, addSchedule, removeSchedule, agentDetail } from './chat';
import { usage } from './usage';
import { listAccounts, switchTo, setAlias, deleteAccount, loginStart, loginCode, loginCancel } from './accounts';
import { versionInfo, selfUpdate } from './selfupdate';
import { pushStatus, registerDevice, pushNotify, setPresence, activeDevice, pushSettings, savePushSettings, listDevices, setDevicePolicy, startPushTicker, pushLog, type Policy } from './push';
import { chatFile, recentFiles, keepingItem, keepingItems, keepingSearch, keepingProjects } from './chatfiles';
import type { ChoiceAnswer } from './askscreen';
import { listChats, getChat, updateChat, chatDetail, backToAnswer, closeChat, removeChat, restoreChat, pollStats, markSeenAll, subscribe, sendAny, answerAny, answerTmux, padKeys, interruptAny, adoptRun, openTmuxChat, startTmuxWatch, syncSessions } from './chat';
import { launchRun, cleanupRun, stopRun, getRunDiff, loadRunDocs, mergeRun, getRunTermInfo, steerRun, exportRun, prRun, integrateRuns, planFanout, reviewTask, syncRun, openWorkbench, spawnSubtasks, listSubtasks, resolveAgentToken, taskCloseRisk, launchGroupTask, isRunLive, liveInPlaceRun, askGroupCoordinator, computeRunOutputs, normalizeOutputs, listReclaimableWorktrees, pruneWorktrees, worktreeDisk, listOrphanTmux, killTmuxSessions, noopSignal, groupOverlap, landTarget, mergePreview, startLandResolve, listDocuments, verifyRun, verifyBase, openSessionAt, deleteSession, getScrollback, sendRunInput, getRunPwd, getSessionChat, tmuxNewSession, claudeTagEnvForRun, INSTANCE_TAG, ensureRunTmux } from './orchestrator';
import { tmuxInstanceEnv } from './core';
import { openTerm } from './term';
import { attach as agentAttach, feed as agentFeed, input as agentInput, onExit as agentExit, detach as agentDetach, allAgentStates, spottedPorts } from './agentstate';
import { scanListeners, scanPort, killPid, dropCache as dropListenerCache } from './procscan';
import { addSink, removeSink, broadcast } from './hub';
import { getProvider, listProviders } from './providers';
import { remoteState, setServe, setFunnel } from './remote';
import { BOARD_HTML } from './board';
import { COCKPIT_HTML } from './cockpit';
import { listDir as fsListDir, readForView as fsReadForView, readRaw as fsReadRaw, writeText as fsWriteText, findFiles as fsFindFiles, uploadFile as fsUploadFile, withinFilesRoot } from './files';
import { ensureWorkDoc, readWorkDoc, writeWorkDoc, removeWorkDoc, workDocPath, workDocSize } from './workdoc';

const require_ = createRequire(import.meta.url);

// 자가완결 서빙 — CDN 없이 node_modules 의 xterm 배포본을 그대로 낸다.
const VENDOR: Record<string, { pkg: string; rel: string; type: string }> = {
  'xterm.js': { pkg: '@xterm/xterm/package.json', rel: 'lib/xterm.js', type: 'text/javascript' },
  'xterm.css': { pkg: '@xterm/xterm/package.json', rel: 'css/xterm.css', type: 'text/css' },
  'addon-fit.js': { pkg: '@xterm/addon-fit/package.json', rel: 'lib/addon-fit.js', type: 'text/javascript' },
  'addon-unicode11.js': { pkg: '@xterm/addon-unicode11/package.json', rel: 'lib/addon-unicode11.js', type: 'text/javascript' },
  'addon-web-links.js': { pkg: '@xterm/addon-web-links/package.json', rel: 'lib/addon-web-links.js', type: 'text/javascript' },
  'addon-search.js': { pkg: '@xterm/addon-search/package.json', rel: 'lib/addon-search.js', type: 'text/javascript' },
  'addon-clipboard.js': { pkg: '@xterm/addon-clipboard/package.json', rel: 'lib/addon-clipboard.js', type: 'text/javascript' },
  'marked.js': { pkg: 'marked/package.json', rel: 'marked.min.js', type: 'text/javascript' },
};

// 버전 치환은 **모듈 로드 때 한 번** — config.version 은 부트 후 변하지 않고, cockpit.ts 는
// 281KB 짜리 한 문자열이다. 요청마다 전역 정규식으로 다시 훑던 것을 상수로 굳혔다
// (보드는 원래 상수를 그대로 내보낸다 — 두 페이지가 같은 방식이 됐다).
const COCKPIT_PAGE = COCKPIT_HTML.replace(/__COXPIT_VER__/g, config.version);

// ─── 읽기 전용 공유 페이지 (서버 렌더 스냅샷 — 스크립트 0, 액션 0) ───────────
const escH = (x: unknown): string =>
  String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** 경량 마크다운 → HTML (보드 mdLite 의 서버측 판, 동일 문법). 입력은 먼저 escH. */
function mdLiteHTML(src: string): string {
  let s = escH(src);
  s = s.replace(/```[a-z]*\n([\s\S]*?)```/g, (_m, c: string) =>
    '<pre style="background:#0e1118;border:1px solid #222835;border-radius:7px;padding:8px 10px;overflow-x:auto">' + c + '</pre>');
  s = s.replace(/^### (.+)$/gm, '<h3>$1</h3>');
  s = s.replace(/^## (.+)$/gm, '<h2>$1</h2>');
  s = s.replace(/^# (.+)$/gm, '<h2>$1</h2>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/^[-*] (.+)$/gm, '<li>$1</li>');
  s = s.replace(/(<li>[\s\S]*?<\/li>)(?!\s*<li>)/g, '<ul>$1</ul>');
  s = s.split(/\n{2,}/).map((b) => /^<(h2|h3|ul|pre)/.test(b.trim()) ? b : (b.trim() ? '<p>' + b.replace(/\n/g, '<br>') + '</p>' : '')).join('');
  return s;
}

/** 확장자 → content-type 추론(파일 미리보기용). 미지 = octet-stream. */
function contentTypeFor(path: string): string {
  const ext = (path.split('.').pop() ?? '').toLowerCase();
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
    avif: 'image/avif', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8',
    md: 'text/plain; charset=utf-8', json: 'application/json', csv: 'text/csv; charset=utf-8',
    html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
    woff2: 'font/woff2', woff: 'font/woff',
  };
  return map[ext] ?? 'application/octet-stream';
}

/** 공유 페이지 Documents 섹션 — md 는 mdLiteHTML, html 은 sandbox iframe. */
function shareDocsHTML(docs: Array<{ path: string; kind: string; content: string }>): string {
  if (!docs.length) return '';
  const body = docs.map((d) => d.kind === 'md'
    ? `<div class="doc"><div class="doc-h">${escH(d.path)}</div><div class="doc-b">${mdLiteHTML(d.content)}</div></div>`
    : `<div class="doc"><div class="doc-h">${escH(d.path)}</div><iframe sandbox="" class="doc-frame" srcdoc="${escH(d.content)}"></iframe></div>`).join('');
  return `<div class="sec">Documents</div>${body}`;
}

/** 보드 humanize 의 서버측 축약판 — 이벤트 한 줄을 {k, t} 로. null = 잡음. */
function shareLine(kind: string, payload: string): { k: string; t: string } | null {
  if (kind === 'steer') return { k: 'steer', t: '→ ' + payload };
  if (kind === 'ask') return { k: 'ask', t: '? ' + payload };
  if (kind === 'sync' || kind === 'pr' || kind === 'export') return { k: kind, t: payload };
  if (kind === 'stderr' || kind === 'error') return { k: kind, t: payload };
  try {
    const o = JSON.parse(payload) as {
      type?: string; subtype?: string; text?: string; result?: string; worktree?: string;
      message?: { content?: Array<{ type?: string; text?: string; name?: string; input?: Record<string, string> }> };
    };
    if (o.type === 'system') return o.subtype === 'init' || !o.subtype ? { k: 'session', t: 'started' } : null;
    if (o.type === 'user') return null;
    if (o.type === 'assistant' && o.message) {
      const parts: string[] = [];
      for (const c of o.message.content ?? []) {
        if (c.type === 'text' && c.text) parts.push(c.text);
        else if (c.type === 'tool_use') {
          const i = c.input ?? {};
          const arg = i.file_path || i.command || i.path || i.pattern || '';
          parts.push('▸ ' + (c.name ?? 'tool') + (arg ? ' — ' + String(arg).split('/').slice(-2).join('/').slice(0, 60) : ''));
        }
      }
      return parts.length ? { k: 'agent', t: parts.join(' · ') } : null;
    }
    if (o.type === 'assistant' && o.text) return { k: 'said', t: o.text };
    if (o.type === 'result') return { k: 'done', t: o.result || 'finished' };
    if (kind === 'meta' && o.worktree) return { k: 'start', t: 'worktree ' + String(o.worktree).split('/').slice(-2).join('/') };
    return null;
  } catch { return payload.trim().startsWith('{') ? null : { k: kind, t: payload.slice(0, 160) }; }
}

function shareDiffHTML(text: string): string {
  if (!text.trim()) return '<span style="color:#5c6675">no changes</span>';
  return text.slice(0, 120_000).split('\n').map((l) => {
    const e = escH(l);
    if (l.startsWith('diff --git') || l.startsWith('+++') || l.startsWith('---')) return `<span class="f">${e}</span>`;
    if (l.startsWith('@@')) return `<span class="h">${e}</span>`;
    if (l.startsWith('+')) return `<span class="a">${e}</span>`;
    if (l.startsWith('-')) return `<span class="d">${e}</span>`;
    return e;
  }).join('\n');
}

function sharePageHTML(
  run: { id: number; status: string; branch: string; agent: string; filesChanged: number; exitSummary: string },
  taskTitle: string,
  events: Array<{ kind: string; payload: string }>,
  diff: string,
  docs: Array<{ path: string; kind: string; content: string }> = [],
): string {
  const lines = events.map((e) => shareLine(e.kind, e.payload)).filter((x): x is { k: string; t: string } => !!x);
  const sc: Record<string, string> = { done: '#3fb970', merged: '#4ec9b0', failed: '#e5534b', error: '#e5534b', stopped: '#a371f7', running: '#4184e4', open: '#4ec9b0' };
  const color = sc[run.status] ?? '#8792a2';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>coxpit · r${run.id} — ${escH(taskTitle)}</title>
<style>
  body{margin:0;background:#0b0d12;color:#dee4ec;font-family:-apple-system,'Segoe UI',sans-serif;font-size:14px;line-height:1.55}
  .wrap{max-width:960px;margin:0 auto;padding:28px 18px 60px}
  .hd{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:4px}
  .mark{color:#4ec9b0;font-family:ui-monospace,monospace;font-weight:700}
  .rid{color:#5c6675;font-family:ui-monospace,monospace}
  h1{font-size:17px;margin:6px 0 2px}
  .chip{display:inline-block;font-family:ui-monospace,monospace;font-size:11px;text-transform:uppercase;letter-spacing:.08em;
    padding:2px 10px;border:1px solid ${color};border-radius:999px;color:${color}}
  .meta{color:#5c6675;font-family:ui-monospace,monospace;font-size:11.5px;margin:8px 0 22px}
  .sec{font-family:ui-monospace,monospace;font-size:10px;text-transform:uppercase;letter-spacing:.14em;color:#5c6675;
    border-bottom:1px solid #222835;padding-bottom:6px;margin:26px 0 10px}
  .tl{font-family:ui-monospace,monospace;font-size:12px;display:flex;flex-direction:column;gap:6px}
  .tl .k{color:#4ec9b0;display:inline-block;min-width:64px}
  .tl .t{color:#8792a2;word-break:break-word}
  pre{background:#0e1118;border:1px solid #222835;border-radius:10px;padding:14px;overflow-x:auto;
    font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;word-break:break-all}
  .f{color:#4ec9b0;font-weight:600}.h{color:#4184e4}.a{color:#3fb970}.d{color:#e5534b}
  .sum{background:#12151c;border:1px solid #222835;border-radius:10px;padding:12px 14px;color:#8792a2;font-size:13px}
  .doc{margin-bottom:18px}
  .doc-h{font-family:ui-monospace,monospace;font-size:10.5px;color:#4ec9b0;border-bottom:1px solid #222835;padding-bottom:5px;margin-bottom:8px;word-break:break-all}
  .doc-b{font-size:13.5px;line-height:1.65;color:#8792a2}
  .doc-b h1,.doc-b h2{font-size:15px;color:#dee4ec;margin:12px 0 6px}
  .doc-b h3{font-size:13px;color:#dee4ec;margin:10px 0 4px}
  .doc-b ul{margin:4px 0 8px;padding-left:18px}.doc-b li{margin-bottom:3px}
  .doc-b strong{color:#dee4ec}.doc-b p{margin:0 0 8px}
  .doc-b code{font-family:ui-monospace,monospace;font-size:.9em;background:#0e1118;padding:1px 5px;border-radius:4px;color:#4ec9b0}
  .doc-frame{width:100%;height:420px;border:1px solid #222835;border-radius:8px;background:#fff}
  .ft{margin-top:40px;color:#3d4657;font-size:12px;font-family:ui-monospace,monospace}
  .ft a{color:#4ec9b0;text-decoration:none}
</style></head><body><div class="wrap">
  <div class="hd"><span class="mark">coxpit</span><span class="rid">r${run.id}</span><span class="chip">${escH(run.status)}</span></div>
  <h1>${escH(taskTitle)}</h1>
  <div class="meta">branch ${escH(run.branch || '—')} · ${run.filesChanged} file(s) changed · agent ${escH(run.agent)}</div>
  ${run.exitSummary ? `<div class="sum">${escH(run.exitSummary)}</div>` : ''}
  ${shareDocsHTML(docs)}
  <div class="sec">Timeline</div>
  <div class="tl">${lines.map((l) => `<div><span class="k">${escH(l.k)}</span><span class="t">${escH(l.t.slice(0, 220))}</span></div>`).join('') || '<span style="color:#5c6675">no events</span>'}</div>
  <div class="sec">Diff</div>
  <pre>${shareDiffHTML(diff)}</pre>
  <div class="ft">read-only snapshot shared via <a href="https://github.com/hanmariyang/coxpit-oss">coxpit</a></div>
</div></body></html>`;
}

// macOS 의 machine-wide pty 상한(kern.tty.ptmx_max). 1회 캐시. 다른 OS 는 null.
let cachedPtyMax: number | null | undefined;
function ptyMax(): number | null {
  if (cachedPtyMax !== undefined) return cachedPtyMax;
  cachedPtyMax = null;
  if (process.platform === 'darwin') {
    try {
      const n = Number(execFileSync('sysctl', ['-n', 'kern.tty.ptmx_max'], { timeout: 2000 }).toString().trim());
      cachedPtyMax = Number.isFinite(n) && n > 0 ? n : null;
    } catch { cachedPtyMax = null; }
  }
  return cachedPtyMax;
}

const wfJson = (v: unknown): string => JSON.stringify(wellFormed(v));

export async function buildServer(): Promise<FastifyInstance> {
  // 로거: 쿼리스트링의 캡처 키(?k=…)가 데몬 로그에 평문으로 남지 않게 가린다(issue #13).
  // (프록시/엣지 로그는 데몬이 못 막지만, 캡처 키는 저가치·회전가능이라 감수 가능.)
  const app = Fastify({ logController: new LogController({ disableRequestLogging: true }), logger: {
    redact: {
      paths: ['req.url'],
      censor: (v: unknown) => (typeof v === 'string' ? v.replace(/([?&]k=)[^&]*/g, '$1REDACTED') : v),
    },
  } });
  // REST 응답 객체도 같은 이유로 짝 잃은 서로게이트를 고친다(앱 reload · 목록이 이 길)
  app.addHook('preSerialization', async (_req, _reply, payload) => wellFormed(payload));
  // 요청 로그는 느린 것(300ms 넘음)과 오류만: 요청마다 두 줄씩 하루 4.5MB 가 쌓였고 회전도 없었다
  app.addHook('onResponse', (req, reply, done) => {
    const ms = reply.elapsedTime;
    if (ms > 300 || reply.statusCode >= 500) req.log.info({ url: req.url, method: req.method, status: reply.statusCode, ms: Math.round(ms) }, ms > 300 ? 'slow' : 'error');
    done();
  });
  // 살아있는 웹 터미널 수 — pty 압력 조기경보(/api/health)용. openTerm 성공 시 +1, 소켓 close 시 -1.
  // 누수가 재발하면 이 값이 실제 열린 탭보다 커지지 않아도(닫을 때 감소), machine-wide ptmx 대비
  // 이 데몬의 부하를 노출한다. leak 재발 자체는 회귀 테스트(test/pty-fd.mjs)가 잡는다.
  let liveTerminals = 0;
  await app.register(websocket);
  // urlencoded 본문 파서(deps 0) — login/setup 폼이 real navigation POST 를 보내면
  // 브라우저가 그 응답의 Set-Cookie 를 확정 커밋한다(Safari fetch-then-replace 레이스 회피).
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      try {
        const out: Record<string, string> = {};
        const p = new URLSearchParams(body as string);
        for (const [k, v] of p.entries()) out[k] = v;
        done(null, out);
      } catch (e) { done(e as Error, undefined); }
    },
  );
  app.addHook('onRequest', authGate);

  // 무인증 헬스(외부 감시용)
  app.get('/api/health', async () => {
    const max = ptyMax();
    // v6.0 T6b — worktree 디스크 빚을 바깥(모니터링)에서도 볼 수 있게. 값은 캐시에서 나오고
    // du 는 배경에서 돈다(health 는 기다리지 않는다). 없거나 0 이면 아예 싣지 않는다.
    const wt = await worktreeDisk().catch(() => null);
    const mem = process.memoryUsage();
    return {
      ok: true, name: 'coxpit', version: config.version, terminals: liveTerminals,
      rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576), uptimeS: Math.round(process.uptime()),
      poll: pollStats(),
      ...(max ? { ptyMax: max } : {}),
      ...(wt && wt.count ? { worktrees: { count: wt.count, sizeKb: wt.sizeKb } } : {}),
    };
  });

  // 서빙되는 한 장짜리 페이지는 **절대 캐시하지 않는다**. 두 페이지 전부 HTML 안에 JS 가 들어 있어서,
  // 브라우저·PWA 가 옛 문서를 물고 있으면 고친 코드가 기기에 아예 도착하지 않는다(폰에서 "고쳤는데
  // 그대로"의 진짜 원인). 버전이 박힌 /vendor/*·/brand/* 정적 자산은 그대로 캐시한다 — 여기만 no-store.
  const freshPage = (reply: FastifyReply): FastifyReply =>
    reply.header('cache-control', 'no-store').header('pragma', 'no-cache');

  // 플릿 보드(단일 페이지). 인증 게이트 적용됨(무인증 요청은 게이트가 login/setup 페이지로 응답).
  app.get('/', async (_req, reply) => freshPage(reply).type('text/html').send(BOARD_HTML));
  // 터미널 우선 셸(병행 개발) — 백엔드는 보드와 공유. Phase 5에서 데스크톱 기본을 여기로 플립 예정.
  app.get('/cockpit', async (_req, reply) => freshPage(reply).type('text/html').send(COCKPIT_PAGE));

  // ─── 접근키 인증(access-key) ────────────────────────────────────
  // 요청이 tunnel/https 를 탔나 — Secure 쿠키 여부 결정용.
  const isSecureReq = (req: { headers: Record<string, unknown> }): boolean => {
    const proto = String(req.headers['x-forwarded-proto'] ?? '');
    return proto.split(',')[0]!.trim() === 'https' || req.headers['cf-connecting-ip'] != null;
  };
  const REMEMBER_MS = 30 * 24 * 60 * 60 * 1000; // 30d
  // 세션 쿠키 헤더 조립(라이브러리 없이). remember → Max-Age 30d, else 세션 쿠키.
  const setSessionCookie = (
    reply: FastifyReply, req: { headers: Record<string, unknown> }, remember: boolean,
  ): void => {
    const expiry = remember ? Date.now() + REMEMBER_MS : 0;
    const value = signSession(expiry);
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(value)}`,
      'Path=/', 'HttpOnly', 'SameSite=Lax',
    ];
    if (remember) parts.push(`Max-Age=${Math.floor(REMEMBER_MS / 1000)}`);
    if (isSecureReq(req)) parts.push('Secure');
    reply.header('set-cookie', parts.join('; '));
  };
  const socketIp = (req: { socket?: { remoteAddress?: string } }): string =>
    String(req.socket?.remoteAddress ?? '');
  // real form navigation POST(urlencoded + nav flag) 인가 — 그러면 JSON 대신 303/HTML 로 답한다.
  // 이 경로는 브라우저가 응답의 Set-Cookie 를 커밋한 뒤 GET / 로 이동하므로 Safari 쿠키 레이스가 없다.
  const isFormNav = (req: { body?: unknown; headers: Record<string, unknown> }): boolean => {
    const ct = String(req.headers['content-type'] ?? '');
    const b = (req.body ?? {}) as { nav?: unknown };
    return ct.includes('application/x-www-form-urlencoded') || b.nav != null;
  };
  const truthy = (v: unknown): boolean =>
    v === true || v === 'true' || v === 'on' || v === '1' || v === 1;

  // 첫 실행 셋업(anti-claim) — 셋업 토큰 일치 OR 진짜 로컬(loopback+no-fwd)만 허용.
  // 키가 이미 있으면 409(단발). 성공 시 해시 저장 + 세션 쿠키.
  app.post('/api/auth/setup', async (req, reply) => {
    const nav = isFormNav(req);
    // form-nav 실패는 로그인 페이지를 에러와 함께 다시 렌더(JSON 자동화는 아래처럼 JSON 유지).
    const fail = (code: number, detail: string): FastifyReply => {
      if (nav) return reply.type('text/html').code(code).send(loginPageHTML(true, { error: detail }));
      return reply.code(code).send({ error: 'setup', detail });
    };
    if (authMode().mode !== 'setup') return fail(409, 'already configured');
    const b = (req.body ?? {}) as { key?: string; token?: string; remember?: unknown };
    const key = String(b.key ?? '');
    if (key.length < 6) return fail(400, 'use at least 6 characters');
    const gate = setupAllowed(req.headers as Record<string, unknown>, socketIp(req), String(b.token ?? ''));
    if (!gate.ok) {
      return fail(403, 'paste the one-time setup token from the daemon log (this request is not local)');
    }
    storeKey(key); // 평문 키는 절대 로그하지 않음
    setSessionCookie(reply, req, truthy(b.remember));
    // form-nav → 303 redirect to /(브라우저가 Set-Cookie 커밋 후 이동). JSON → 201.
    if (nav) return reply.code(303).header('location', '/').send();
    return reply.code(201).send({ ok: true });
  });

  // 언락 — 상수시간 검증 + per-client 레이트리밋(백오프). 성공 시 세션 쿠키.
  app.post('/api/auth/unlock', async (req, reply) => {
    const nav = isFormNav(req);
    const fail = (code: number, detail: string): FastifyReply => {
      if (nav) return reply.type('text/html').code(code).send(loginPageHTML(false, { error: detail }));
      return reply.code(code).send({ error: 'unlock', detail });
    };
    const m = authMode();
    if (m.mode === 'disabled') {
      if (nav) return reply.code(303).header('location', '/').send();
      return reply.send({ ok: true });
    }
    if (m.mode === 'setup') return fail(409, 'set an access key first');
    const id = clientKey(req.headers as Record<string, unknown>, socketIp(req));
    const rc = rateCheck(id);
    if (rc.blocked) {
      const secs = Math.ceil(rc.retryMs / 1000);
      return fail(429, `too many attempts — try again in ${secs}s`);
    }
    const b = (req.body ?? {}) as { key?: string; remember?: unknown };
    if (verifyKey(String(b.key ?? ''), m)) {
      rateReset(id);
      setSessionCookie(reply, req, truthy(b.remember));
      if (nav) return reply.code(303).header('location', '/').send();
      return reply.send({ ok: true });
    }
    const after = rateFail(id);
    const detail = after.retryMs > 0
      ? `wrong key — try again in ${Math.ceil(after.retryMs / 1000)}s`
      : `wrong key — ${after.attemptsLeft} attempt(s) left`;
    return fail(401, detail);
  });

  // 로그아웃 — 쿠키 제거(Max-Age=0).
  app.post('/api/auth/logout', async (req, reply) => {
    const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
    if (isSecureReq(req)) parts.push('Secure');
    reply.header('set-cookie', parts.join('; '));
    return reply.send({ ok: true });
  });

  // 보드 하이드레이션 — machines/repos/tasks/runs(+events)/captures 한 방에.
  // 기본 view=active: 닫힌 태스크·그 run·이벤트 전량을 내리지 않는다(수백 run 시 페이로드 폭발 방지).
  // 이벤트는 활성 run 당 최근 40개만(카드는 8, 모달은 전량 refetch). view=all 은 구버전 전량.
  const EVENT_CAP = 40;
  app.get('/api/fleet', async (req) => {
    const view = ((req.query ?? {}) as { view?: string }).view === 'all' ? 'all' : 'active';
    const [ms, rs, allTasks, dcs, gs] = await Promise.all([
      db.select().from(machines),
      db.select().from(repos),
      db.select().from(tasks),
      db.select().from(designCaptures),
      db.select().from(taskGroups),
    ]);
    const activeTasks = allTasks.filter((t) => t.status !== 'closed');
    const closedCount = allTasks.length - activeTasks.length;
    const ts = view === 'all' ? allTasks : activeTasks;
    const taskIds = ts.map((t) => t.id);
    // run 도 **보는 뷰만** 가져온다 — 전량 로드 후 JS 필터가 아니라 SQL WHERE.
    // 정렬을 명시하는 건 필터가 끼어도 클라이언트가 받던 id 오름차순을 그대로 지키기 위함이다.
    const rns: Array<typeof agentRuns.$inferSelect> = view === 'all'
      ? await db.select().from(agentRuns).orderBy(asc(agentRuns.id))
      : taskIds.length
        ? await db.select().from(agentRuns).where(inArray(agentRuns.taskId, taskIds)).orderBy(asc(agentRuns.id))
        : [];
    const runIds = rns.map((r) => r.id);
    // 이벤트는 run 당 최근 EVENT_CAP 개만 **SQL 에서** 잘라 온다. 전량 로드 후 JS 슬라이스가
    // 정확히 고치려던 그 낭비다(활성 run 의 모든 이벤트 행을 메모리에 올렸다).
    // 창 함수로 run 별 역순 번호를 매겨 상한 안쪽만 남기고, 클라이언트가 기대하는 id 오름차순으로 낸다.
    const evs: Array<{ run_id: number; kind: string; payload: string }> = runIds.length
      ? await db.all<{ run_id: number; kind: string; payload: string }>(sql`
          SELECT id, run_id, kind, payload FROM (
            SELECT id, run_id, kind, payload,
                   ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY id DESC) AS rn
            FROM agent_events WHERE ${inArray(agentEvents.runId, runIds)}
          ) WHERE rn <= ${EVENT_CAP} ORDER BY run_id ASC, id ASC`)
      : [];
    const byRun = new Map<number, Array<{ kind: string; payload: string }>>();
    for (const e of evs) {
      const arr = byRun.get(e.run_id) ?? [];
      arr.push({ kind: e.kind, payload: e.payload });
      byRun.set(e.run_id, arr);
    }
    const taskOut = new Map(ts.map((t) => [t.id, t.outputs]));
    return {
      machines: ms, repos: rs, tasks: ts, captures: dcs, groups: gs,
      runs: rns.map((r) => {
        const sig = noopSignal(r.status, r.filesChanged, r.exitSummary, taskOut.get(r.taskId) ?? '[]');
        // real 은 언제나 불리언으로 나간다 — 클라이언트는 real===false 하나만 보고 dry 칩을 그린다.
        // events 는 이미 SQL 에서 EVENT_CAP 으로 잘려 왔다 — 여기서 또 자르지 않는다.
        return { ...r, real: !!r.real, events: byRun.get(r.id) ?? [], noop: sig.noop, noopReason: sig.reason };
      }),
      counts: { activeTasks: activeTasks.length, closedTasks: closedCount },
      // 지금 터미널이 붙어 있는 run 의 에이전트 상태(runId → {state,detail,ts}).
      // 하이드레이션용 — 새로 뜬 코크핏이 다음 agentstate 델타를 기다리지 않게. 붙어 있는 동안만 존재한다.
      agentStates: allAgentStates(),
      // 보드 헤더 "어느 데몬에 붙어 있나" 표시용 (인증 뒤라 dbPath 노출 가능)
      // authOpen = 비밀번호 미설정 → Funnel(공개) 가드가 켜져야 함(원격접근 카드용)
      daemon: {
        version: config.version, pid: process.pid, port: config.port, dbPath: config.dbPath,
        // authOpen = 인증이 실질 열려있음(disabled 또는 아직 키 미설정) → Funnel 가드 켜져야 함
        authOpen: authIsOpen(),
      },
      providers: listProviders(),
    };
  });

  // v5.1 Documents (문서함) — every output the workspace produced, grouped by run (DB-only).
  app.get('/api/documents', async () => await listDocuments());

  // ── Settings (settings.json 레이어) ──────────────────────────────
  // 현재 유효값 + env 잠금 + 인증 상태. 시크릿(키)은 절대 안 내보낸다(hasKey 만).
  app.get('/api/settings', async () => {
    const s = readSettings();
    const m = authMode();
    return {
      effective: {
        port: config.port, portStrict: config.portStrict, host: config.host,
        // filesRoot applies immediately (no restart) — report the LIVE value, not the boot-time one,
        // so the Settings field shows what's actually in force. Precedence: env > settings.json > home.
        filesRoot: process.env.COXPIT_FILES_ROOT ?? s.filesRoot ?? '',
        webhookUrl: config.webhookUrl, publicUrl: config.publicUrl,
        agent: { provider: config.agent.provider, model: config.agent.model, count: config.agent.count, real: config.agent.real },
      },
      stored: s,
      envLocked: config.envLocked,
      auth: { mode: m.mode, exposed: isExposedBind(), hasKey: m.mode === 'stored' || m.mode === 'env', canManage: m.mode !== 'env' && !config.envLocked.authDisabled },
      dataDir: pdirname(config.dbPath),
      version: config.version,
    };
  });

  // 부분 저장. env 로 고정된 필드는 무시(파일이 env 를 못 이김). 포트·호스트는 재시작 반영.
  app.patch('/api/settings', async (req, reply) => {
    const b = (req.body ?? {}) as {
      port?: unknown; portStrict?: unknown; host?: unknown; filesRoot?: unknown; webhookUrl?: unknown; publicUrl?: unknown;
      agent?: { provider?: unknown; model?: unknown; count?: unknown; real?: unknown };
    };
    const patch: Record<string, unknown> = {};
    const L = config.envLocked;
    if (!L.filesRoot && b.filesRoot !== undefined) {
      const fr = String(b.filesRoot).trim();
      if (fr !== '' && !fr.startsWith('/')) return reply.code(400).send({ error: 'file viewer root must be an absolute path, "/" for the whole filesystem, or empty for home' });
      patch.filesRoot = fr;   // applies immediately (files.ts resolves per request)
    }
    if (!L.port && b.port !== undefined) {
      const p = Number(b.port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return reply.code(400).send({ error: 'port must be 1–65535' });
      patch.port = p;
    }
    if (!L.port && b.portStrict !== undefined) patch.portStrict = !!b.portStrict;
    if (!L.host && b.host !== undefined) patch.host = String(b.host);
    if (!L.webhookUrl && b.webhookUrl !== undefined) patch.webhookUrl = String(b.webhookUrl);
    if (!L.publicUrl && b.publicUrl !== undefined) patch.publicUrl = String(b.publicUrl);
    if (b.agent) {
      const a: Record<string, unknown> = {};
      if (b.agent.provider === 'claude-code' || b.agent.provider === 'codex') a.provider = b.agent.provider;
      if (b.agent.model !== undefined) a.model = String(b.agent.model);
      if (b.agent.count !== undefined) { const c = Number(b.agent.count); if (Number.isInteger(c) && c >= 1 && c <= 12) a.count = c; }
      if (!L.real && b.agent.real !== undefined) a.real = !!b.agent.real;
      if (Object.keys(a).length) patch.agent = a;
    }
    const next = writeSettings(patch);
    const portChanged = 'port' in patch || 'portStrict' in patch || 'host' in patch;
    return { ok: true, stored: next, restartRequired: portChanged };
  });

  // 접근 키 셀프서비스 — 설정/변경. env 모드(COXPIT_AUTH_PASS)면 파일로 못 바꿈(409).
  app.post('/api/settings/key', async (req, reply) => {
    if (authMode().mode === 'env' || config.envLocked.authDisabled) return reply.code(409).send({ error: 'auth is controlled by env — unset COXPIT_AUTH_PASS/COXPIT_AUTH_DISABLED to manage the key here' });
    const b = (req.body ?? {}) as { key?: unknown };
    const key = typeof b.key === 'string' ? b.key : '';
    if (key.length < 6) return reply.code(400).send({ error: 'key must be at least 6 characters' });
    storeKey(key);
    return { ok: true };
  });

  // 접근 키 해제 — loopback 이면 무인증, 노출이면 첫 방문 셋업 상태로 되돌아감.
  app.delete('/api/settings/key', async (_req, reply) => {
    if (authMode().mode === 'env' || config.envLocked.authDisabled) return reply.code(409).send({ error: 'auth is controlled by env' });
    clearStored();
    return { ok: true };
  });

  // ── 소유자 UI 상태 — 열어둔 탭 (ui-state.json) ───────────────────
  // 탭 바를 **데몬**이 기억한다. 브라우저 저장소는 캐시 비우기·기기 교체·옛 페이지에 쉽게 날아가는데,
  // 그동안 tmux 세션은 살아 있다 — 새로고침이 돌고 있는 일을 닫아버려선 안 된다.
  app.get('/api/ui/opentabs', async () => readOpenTabs());
  app.put('/api/ui/opentabs', async (req, reply) => {
    try {
      return { ok: true, ...writeOpenTabs(sanitizeOpenTabs(req.body)) };
    } catch (e) {
      // 디스크에 못 썼으면 조용히 성공한 척하지 않는다 — 클라이언트는 localStorage 사본으로 버틴다.
      return reply.code(500).send({ error: `could not persist ui state: ${(e as Error).message}` });
    }
  });

  // 아카이브 — 닫힌 태스크 목록(최신순, 페이지네이션·필터). 카드가 아니라 한 줄 행.
  app.get('/api/archive', async (req) => {
    const q = (req.query ?? {}) as { offset?: string; limit?: string; q?: string; repo?: string; status?: string };
    const offset = Math.max(0, Number(q.offset) || 0);
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 50));
    const conds = [eq(tasks.status, 'closed')];
    if (q.q) conds.push(like(tasks.title, `%${q.q}%`));
    if (q.repo) conds.push(eq(tasks.repoId, Number(q.repo)));
    const where = conds.length === 1 ? conds[0] : and(...conds);
    let closed = await db.select().from(tasks).where(where).orderBy(desc(tasks.id));
    // status 필터 = 태스크의 run 중 그 상태를 가진 게 있어야 함(런 로드 후 필터)
    const repoName = new Map((await db.select().from(repos)).map((r) => [r.id, r.name]));
    const grpTitle = new Map((await db.select().from(taskGroups)).map((g) => [g.id, g.title]));
    const total0 = closed.length;
    const page = closed.slice(offset, offset + limit);
    // 페이지에 실릴 태스크의 run 을 **한 번에** 긁어 taskId 로 묶는다.
    // 태스크마다 한 방씩 쏘던 N+1(50행 페이지 = 51 쿼리)을 한 쿼리로 접었다.
    const pageIds = page.map((t) => t.id);
    const runsByTask = new Map<number, Array<typeof agentRuns.$inferSelect>>();
    if (pageIds.length) {
      const pageRuns = await db.select().from(agentRuns)
        .where(inArray(agentRuns.taskId, pageIds)).orderBy(asc(agentRuns.id));
      for (const r of pageRuns) {
        const arr = runsByTask.get(r.taskId) ?? [];
        arr.push(r);
        runsByTask.set(r.taskId, arr);
      }
    }
    const rows = [];
    for (const t of page) {
      const rs = runsByTask.get(t.id) ?? [];
      if (q.status && !rs.some((r) => r.status === q.status)) continue;
      rows.push({
        taskId: t.id, title: t.title, repoName: repoName.get(t.repoId) ?? '?',
        groupTitle: t.groupId != null ? grpTitle.get(t.groupId) ?? null : null,
        closedAt: t.closedAt ? Math.floor(t.closedAt.getTime() / 1000) : (t.createdAt ? Math.floor(t.createdAt.getTime() / 1000) : 0),
        runs: rs.map((r) => ({ id: r.id, status: r.status, filesChanged: r.filesChanged, agent: r.agent, model: r.model, real: !!r.real })),
      });
    }
    // status 필터가 있으면 total 은 근사(페이지 내 필터) — UI 는 rows 로만 판단하니 total0 유지.
    return { total: total0, rows };
  });

  // 회수 가능한 고아 worktree — closed task 또는 failed/error/stopped run 의 worktree 만.
  // running/preparing/pending/done 은 절대 포함 안 됨(활성·성공-미머지 보호). authGate 뒤.
  app.get('/api/worktrees', async () => {
    const items = await listReclaimableWorktrees();
    const totalKb = items.reduce((s, w) => s + (w.sizeKb || 0), 0);
    return { items, totalKb };
  });

  // 회수 실행 — body.runIds(선택 부분집합) 또는 전체. cleanupRun 재사용 + git worktree prune.
  app.post('/api/worktrees/prune', async (req) => {
    const b = (req.body ?? {}) as { runIds?: number[] };
    const runIds = Array.isArray(b.runIds)
      ? b.runIds.map((n) => Number(n)).filter((n) => Number.isInteger(n))
      : undefined;
    return pruneWorktrees(runIds);
  });

  // v6.0 T6 — 고아 tmux 세션(위 worktree 회수와 같은 유지보수 가족). DB 에 run 기록이 없는 `coxpit-r*` 만 목록에 든다.
  // 살아 있는 run 의 세션은 애초에 나오지 않고, 빈 셸이 아닌 것은 idle:false 로 표시만 된다.
  app.get('/api/tmux/orphans', async () => ({ sessions: await listOrphanTmux() }));

  // 선택 종료 — 이름 배열만 받는다. 서버가 고아 목록을 다시 떠서 그 안의 것만, '=' 정확 일치로 죽인다.
  app.post('/api/tmux/orphans/kill', async (req, reply) => {
    const b = (req.body ?? {}) as { sessions?: unknown };
    if (!Array.isArray(b.sessions)) return reply.code(400).send({ error: 'sessions must be an array of session names' });
    return killTmuxSessions(b.sessions.map((s) => String(s)));
  });

  // ─── 머신 레지스트리 ────────────────────────────────────────────
  app.get('/api/machines', async () => ({ machines: await db.select().from(machines) }));

  app.post('/api/machines', async (req, reply) => {
    const b = (req.body ?? {}) as {
      slug?: string; name?: string; address?: string; sshUser?: string; kind?: string;
    };
    const slug = (b.slug ?? '').trim();
    if (!slug) return reply.code(400).send({ error: 'slug required' });
    try {
      await db.insert(machines).values({
        slug,
        name: b.name ?? slug,
        address: b.address ?? '',
        sshUser: b.sshUser ?? '',
        kind: b.kind ?? (b.address ? 'remote' : 'local'),
      });
    } catch {
      return reply.code(409).send({ error: 'slug exists' });
    }
    return reply.code(201).send({ ok: true, slug });
  });

  // 머신 상세 + 소속 repo
  app.get('/api/machines/:slug', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const rows = await db.select().from(machines).where(eq(machines.slug, slug)).limit(1);
    const m = rows[0];
    if (!m) return reply.code(404).send({ error: 'not found' });
    const mrepos = await db.select().from(repos).where(eq(repos.machineId, m.id));
    return { machine: m, repos: mrepos };
  });

  // 도달성 프로브 — SSH(또는 로컬)로 git/tmux/os 확인, online/lastSeen 갱신.
  app.post('/api/machines/:slug/probe', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const rows = await db.select().from(machines).where(eq(machines.slug, slug)).limit(1);
    const m = rows[0];
    if (!m) return reply.code(404).send({ error: 'not found' });

    const agentBin = config.agent.bin;
    const codexBin = config.codex.bin;
    const cmd = [
      'echo GIT:$(git --version 2>&1)',
      'echo TMUX:$(tmux -V 2>&1)',
      `echo AGENT:$(command -v ${shq(agentBin)} >/dev/null 2>&1 && ${shq(agentBin)} --version 2>/dev/null | head -1 || echo missing)`,
      `echo CODEX:$(command -v ${shq(codexBin)} >/dev/null 2>&1 && ${shq(codexBin)} --version 2>/dev/null | head -1 || echo missing)`,
      'echo OS:$(uname -sr 2>&1)',
    ].join('; ');
    const r = await runShellOn(m, cmd, 20000);

    const pick = (key: string): string => {
      const line = r.stdout.split('\n').find((l) => l.startsWith(`${key}:`));
      return line ? line.slice(key.length + 1).trim() : '';
    };
    const gitStr = pick('GIT');
    const tmuxStr = pick('TMUX');
    const agentStr = pick('AGENT');
    const codexStr = pick('CODEX');
    const reachable = r.ok;
    const git = { ok: /git version/i.test(gitStr), version: gitStr };
    const tmux = { ok: /tmux \d/i.test(tmuxStr), version: tmuxStr };
    // 에이전트 CLI 존재 여부(인증까지는 여기서 알 수 없음 — 첫 real run 이 판정)
    const agent = { ok: agentStr !== '' && agentStr !== 'missing', version: agentStr, bin: agentBin };
    // 두 번째 프로바이더(선택) — 없어도 ready 판정엔 영향 없음
    const codex = { ok: codexStr !== '' && codexStr !== 'missing', version: codexStr, bin: codexBin };

    await db.update(machines)
      .set({ online: reachable, lastSeen: new Date() })
      .where(eq(machines.id, m.id));

    return {
      slug, reachable,
      git, tmux, agent, codex, os: pick('OS'),
      ready: reachable && git.ok && tmux.ok,
      error: reachable ? undefined : (r.stderr.trim() || `ssh exit ${r.code}`),
    };
  });

  // ─── Repo 레지스트리 ────────────────────────────────────────────
  app.get('/api/repos', async (req) => {
    const q = (req.query ?? {}) as { machine?: string };
    if (q.machine) {
      const mr = await db.select().from(machines).where(eq(machines.slug, q.machine)).limit(1);
      if (!mr[0]) return { repos: [] };
      return { repos: await db.select().from(repos).where(eq(repos.machineId, mr[0].id)) };
    }
    return { repos: await db.select().from(repos) };
  });

  // repo 등록 — 경로가 실제 git work-tree 인지 원격/로컬 검증 후 insert.
  app.post('/api/repos', async (req, reply) => {
    const b = (req.body ?? {}) as { machineSlug?: string; path?: string; name?: string };
    const machineSlug = (b.machineSlug ?? '').trim();
    const path = (b.path ?? '').trim();
    if (!machineSlug || !path) return reply.code(400).send({ error: 'machineSlug and path required' });

    const mr = await db.select().from(machines).where(eq(machines.slug, machineSlug)).limit(1);
    const m = mr[0];
    if (!m) return reply.code(404).send({ error: 'machine not found' });

    // 기본 브랜치는 "지금 체크아웃된 브랜치"가 아니라 repo 의 진짜 기본값:
    // origin/HEAD → 로컬 main/master → 현재 HEAD(symbolic-ref, unborn 무에러) 순으로 감지.
    // 마지막 세그먼트는 커밋 존재 여부(--verify HEAD) — 커밋 0개 repo 는 등록 거절.
    const g = `git -C ${shq(path)}`;
    const cmd =
      `${g} rev-parse --is-inside-work-tree 2>&1` +
      ` && echo '---B---'` +
      ` && { ${g} symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || true; }` +
      ` && echo '---C---'` +
      ` && { ${g} show-ref --verify -q refs/heads/main && echo main || { ${g} show-ref --verify -q refs/heads/master && echo master; } || true; }` +
      ` && echo '---D---'` +
      ` && { ${g} symbolic-ref --short HEAD 2>/dev/null || true; }` +   // unborn 에서도 무에러
      ` && echo '---E---'` +
      ` && { ${g} rev-parse --verify -q HEAD >/dev/null 2>&1 && echo yes || echo no; }`;
    const r = await runShellOn(m, cmd);
    const isRepo = r.ok && /(^|\n)true(\n|$)/.test(r.stdout);
    if (!isRepo) {
      return reply.code(400).send({
        error: 'not a git work-tree',
        detail: (r.stdout || r.stderr).trim().slice(0, 400),
      });
    }
    const seg = (a: string, b: string): string =>
      ((r.stdout.split(a)[1] ?? '').split(b)[0] ?? '').trim();
    const hasCommit = (r.stdout.split('---E---')[1] ?? '').trim() === 'yes';
    if (!hasCommit) {
      return reply.code(400).send({
        error: 'this repository has no commits yet',
        code: 'NO_COMMITS',
        hint: 'make an initial commit first — or use Start a new project to have coxpit do it',
      });
    }
    const originHead = seg('---B---', '---C---').replace(/^origin\//, '');
    const localMain = seg('---C---', '---D---');
    const headNow = seg('---D---', '---E---');
    const branch = originHead || localMain || headNow || 'main';
    const name = (b.name ?? '').trim() || path.split('/').filter(Boolean).pop() || path;

    const ins = await db.insert(repos).values({
      machineId: m.id, path, name, defaultBranch: branch,
    }).returning();

    return reply.code(201).send({ ok: true, repo: ins[0] });
  });

  // greenfield — "Start a new project": 빈/미존재/커밋없는 경로에만 git init + 빈 초기 커밋을
  // 심고 등록한다. coxpit 이 git init 을 하는 유일한 자리 — 파일 있는 폴더는 절대 건드리지 않는다.
  app.post('/api/repos/new', async (req, reply) => {
    const b = (req.body ?? {}) as { machineSlug?: string; path?: string; name?: string };
    const machineSlug = (b.machineSlug ?? '').trim();
    const path = (b.path ?? '').trim();
    if (!machineSlug || !path) return reply.code(400).send({ error: 'machineSlug and path required' });
    if (!path.startsWith('/')) return reply.code(400).send({ error: 'path must be absolute' });

    const mr = await db.select().from(machines).where(eq(machines.slug, machineSlug)).limit(1);
    const m = mr[0];
    if (!m) return reply.code(404).send({ error: 'machine not found' });

    const g = `git -C ${shq(path)}`;
    const probe =
      `if [ ! -e ${shq(path)} ]; then echo MISSING;` +
      ` elif [ ! -d ${shq(path)} ]; then echo NOTDIR;` +
      ` elif [ -d ${shq(path)}/.git ]; then { ${g} rev-parse --verify -q HEAD >/dev/null 2>&1 && echo REPO_HAS_COMMITS || echo REPO_EMPTY; };` +
      ` elif [ -z "$(ls -A ${shq(path)} 2>/dev/null)" ]; then echo EMPTYDIR;` +
      ` else echo NONEMPTY; fi`;
    const pr = await runShellOn(m, probe, 20000);
    if (!pr.ok) return reply.code(400).send({ error: 'could not inspect path', detail: (pr.stdout || pr.stderr).trim().slice(0, 400) });
    const kind = pr.stdout.trim().split('\n').pop()?.trim() ?? '';

    if (kind === 'NOTDIR') return reply.code(400).send({ error: 'path is not a directory' });
    if (kind === 'REPO_HAS_COMMITS') return reply.code(409).send({ error: 'already a repository with commits — use Register' });
    if (kind === 'NONEMPTY') return reply.code(409).send({ error: 'folder is not empty — greenfield never touches existing files' });
    if (kind !== 'MISSING' && kind !== 'EMPTYDIR' && kind !== 'REPO_EMPTY') {
      return reply.code(400).send({ error: 'could not classify path', detail: (pr.stdout || pr.stderr).trim().slice(0, 400) });
    }

    // init(필요 시) + 빈 초기 커밋 — 이 커밋이 worktree 가 브랜치할 base.
    // mergeRun 과 동일 관례: coxpit ident, gpgsign off.
    const seed =
      `mkdir -p ${shq(path)} && cd ${shq(path)}` +
      ` && { [ -d .git ] || git init -b main; }` +
      ` && git -c user.name='coxpit' -c user.email='coxpit@local' -c commit.gpgsign=false` +
      ` commit --allow-empty -m 'coxpit: initial commit'`;
    const sr = await runShellOn(m, seed, 20000);
    if (!sr.ok) return reply.code(422).send({ error: 'could not initialize the project', detail: (sr.stdout || sr.stderr).trim().slice(0, 400) });

    // REPO_EMPTY 는 기존 unborn 브랜치가 master 일 수 있음 — seed 후 실제 브랜치를 읽는다.
    // init 케이스는 항상 main.
    let branch = 'main';
    if (kind === 'REPO_EMPTY') {
      const br = await runShellOn(m, `git -C ${shq(path)} symbolic-ref --short HEAD 2>/dev/null || echo main`, 10000);
      branch = br.stdout.trim().split('\n').pop()?.trim() || 'main';
    }
    const name = (b.name ?? '').trim() || path.split('/').filter(Boolean).pop() || path;

    const ins = await db.insert(repos).values({
      machineId: m.id, path, name, defaultBranch: branch,
    }).returning();

    return reply.code(201).send({ ok: true, repo: ins[0] });
  });

  // repo 삭제 — 열린 태스크가 있으면 거부(이력 보호).
  app.delete('/api/repos/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rp = await db.select().from(repos).where(eq(repos.id, id)).limit(1);
    if (!rp[0]) return reply.code(404).send({ error: 'not found' });
    const open = (await db.select().from(tasks).where(eq(tasks.repoId, id))).filter((t) => t.status !== 'closed');
    if (open.length) return reply.code(409).send({ ok: false, detail: `close ${open.length} open task(s) on this repo first` });
    await db.delete(repos).where(eq(repos.id, id));
    return { ok: true };
  });

  // 기본 브랜치 변경 — merge·Sync base·PR 이 향할 대상. develop-flow repo 대응.
  app.patch('/api/repos/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { defaultBranch?: string; verifyCmd?: string };
    const rp = await db.select().from(repos).where(eq(repos.id, id)).limit(1);
    const repo = rp[0];
    if (!repo) return reply.code(404).send({ error: 'not found' });
    const patch: { defaultBranch?: string; verifyCmd?: string } = {};
    // defaultBranch(선택) — repo 에 존재하는 ref 로 검증
    if (b.defaultBranch !== undefined) {
      const branch = (b.defaultBranch ?? '').trim();
      if (!/^[\w.\-/]{1,80}$/.test(branch)) return reply.code(400).send({ error: 'invalid branch name' });
      const mr = await db.select().from(machines).where(eq(machines.id, repo.machineId)).limit(1);
      const m = mr[0];
      if (!m) return reply.code(404).send({ error: 'machine not found' });
      const check = await runShellOn(m,
        `git -C ${shq(repo.path)} rev-parse --verify --quiet ${shq('refs/heads/' + branch)} >/dev/null && echo OK`, 10000);
      if (!check.stdout.includes('OK')) return reply.code(400).send({ error: `branch '${branch}' not found in the repository` });
      patch.defaultBranch = branch;
    }
    // verifyCmd(선택) — 정착 run 검증 명령. 빈문자 = 검증 끔. 제어문자만 금지, 길이 캡.
    if (b.verifyCmd !== undefined) {
      const vc = String(b.verifyCmd ?? '').trim();
      if (vc.length > 500) return reply.code(400).send({ error: 'verify command too long (max 500)' });
      if (/[\x00-\x1f]/.test(vc)) return reply.code(400).send({ error: "verify command has control characters" });
      patch.verifyCmd = vc;
    }
    if (!Object.keys(patch).length) return reply.code(400).send({ error: 'nothing to update' });
    await db.update(repos).set(patch).where(eq(repos.id, id));
    return { ok: true, ...patch };
  });

  // 디렉토리 브라우저 — repo 등록용 파일 피커(로컬 머신 전용, 인증 게이트 뒤).
  app.get('/api/browse', async (req) => {
    const q = (req.query ?? {}) as { path?: string };
    const start = q.path && q.path.startsWith('/') ? q.path : homedir();
    const p = presolve(start);
    let dirs: Array<{ name: string; isRepo: boolean; isEmpty: boolean }> = [];
    let error: string | undefined;
    try {
      const entries = await readdir(p, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const full = pjoin(p, e.name);
        const isRepo = existsSync(pjoin(full, '.git'));
        // 빈 폴더면 greenfield "Start here" 대상 — 서버 EMPTYDIR 판정(ls -A)과 동일하게
        // 모든 엔트리(닷파일 포함) 0개일 때만. repo 폴더는 Register 로 다루므로 계산 생략.
        let isEmpty = false;
        if (!isRepo) { try { isEmpty = (await readdir(full)).length === 0; } catch { isEmpty = false; } }
        dirs.push({ name: e.name, isRepo, isEmpty });
        if (dirs.length >= 300) break;
      }
      dirs.sort((a, b) => (b.isRepo ? 1 : 0) - (a.isRepo ? 1 : 0) || a.name.localeCompare(b.name));
    } catch {
      error = 'cannot read directory';
      dirs = [];
    }
    return { path: p, parent: pdirname(p), home: homedir(), isRepo: existsSync(pjoin(p, '.git')), dirs, error };
  });

  // ─── File viewer (md/html/pdf/image/text 보기 + .env 등 작은 텍스트 편집) ──────
  // 홈 디렉터리로 감옥(files.ts). owner 전용 도구지만 파일 *내용* 읽기는 browse 보다 위험 → 잼.
  app.get('/api/fs/list', async (req) => {
    const q = (req.query ?? {}) as { path?: string };
    try { return await fsListDir(q.path); }
    catch { return { path: q.path ?? '', parent: '', home: homedir(), entries: [], error: 'outside home or unreadable' }; }
  });
  app.get('/api/fs/find', async (req) => {
    const q = (req.query ?? {}) as { path?: string; q?: string };
    try { return await fsFindFiles(q.path, q.q ?? ''); }
    catch { return { root: q.path ?? '', q: q.q ?? '', results: [], error: 'outside home or unreadable' }; }
  });
  app.get('/api/fs/read', async (req, reply) => {
    const q = (req.query ?? {}) as { path?: string };
    if (!q.path) return reply.code(400).send({ error: 'path required' });
    try { return await fsReadForView(q.path); }
    catch (e: any) { return reply.code(400).send({ error: String(e?.message || e) }); }
  });
  app.get('/api/fs/raw', async (req, reply) => {
    const q = (req.query ?? {}) as { path?: string };
    if (!q.path) return reply.code(400).send({ error: 'path required' });
    try {
      const { name, mime, buf } = await fsReadRaw(q.path);
      // inline so the browser/Electron renders (PDF plugin, <img>, sandboxed <iframe>) instead of downloading
      return reply.type(mime)
        .header('content-disposition', 'inline; filename="' + name.replace(/[^\w.\- ]/g, '_') + '"')
        .header('x-content-type-options', 'nosniff')
        .send(buf);
    } catch (e: any) { return reply.code(400).send({ error: String(e?.message || e) }); }
  });
  // 파일 첨부 — 로컬 파일을 세션 폴더로 업로드(base64). 경로 삽입은 클라가 함. 32MB 바디 허용.
  app.post('/api/fs/upload', { bodyLimit: 32 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as { path?: string; name?: string; dataB64?: string };
    if (!b.path || !b.name || typeof b.dataB64 !== 'string') return reply.code(400).send({ error: 'path, name, dataB64 required' });
    try { const buf = Buffer.from(b.dataB64, 'base64'); return await fsUploadFile(b.path, b.name, buf); }
    catch (e: any) { return reply.code(400).send({ error: String(e?.message || e) }); }
  });
  app.post('/api/fs/write', async (req, reply) => {
    const b = (req.body ?? {}) as { path?: string; content?: string };
    if (!b.path || typeof b.content !== 'string') return reply.code(400).send({ error: 'path and content required' });
    try { return await fsWriteText(b.path, b.content); }
    catch (e: any) { return reply.code(400).send({ error: String(e?.message || e) }); }
  });

  // ─── Design Mode ───────────────────────────────────────────────
  // 캡처 키 = 마스터 접근키와 분리된 저가치 전용 키(issue #13). 오직 이 캡처 엔드포인트만 허가한다.
  // 인증 꺼짐이면 자유, 아니면 ?k=<capture key> 를 검증(마스터 접근키가 아니라 캡처 키로).
  // setup(마스터 키 미설정) 상태여도 캡처 키는 독립적으로 존재하므로 캡처는 동작한다.
  const captureKeyOk = (req: { query?: unknown }): boolean => {
    if (authMode().mode === 'disabled') return true;
    const k = ((req.query ?? {}) as { k?: string }).k ?? '';
    return verifyCaptureKey(k);
  };
  const cors = (reply: { header: (k: string, v: string) => unknown }) => {
    reply.header('access-control-allow-origin', '*');
    reply.header('access-control-allow-methods', 'POST, OPTIONS');
    reply.header('access-control-allow-headers', 'content-type');
  };

  app.options('/api/design/capture', async (_req, reply) => { cors(reply); return reply.code(204).send(); });

  app.post('/api/design/capture', async (req, reply) => {
    cors(reply);
    if (!captureKeyOk(req)) return reply.code(401).send({ error: 'bad capture key' });
    const b = (req.body ?? {}) as { url?: string; selector?: string; html?: string; css?: string; note?: string };
    const ins = await db.insert(designCaptures).values({
      url: (b.url ?? '').slice(0, 500),
      selector: (b.selector ?? '').slice(0, 500),
      html: (b.html ?? '').slice(0, 8000),
      css: (b.css ?? '').slice(0, 4000),
      note: (b.note ?? '').slice(0, 200),
    }).returning();
    broadcast({ type: 'capture', capture: ins[0] });
    return reply.code(201).send({ ok: true, id: ins[0]!.id });
  });

  app.get('/api/design', async () => ({ captures: await db.select().from(designCaptures) }));

  // 캡처 키 조회/회전 — 인증 게이트 뒤(EXEMPT 아님)라 인증된 보드 사용자만 접근한다.
  // 보드가 이걸로 북마클릿 href(?k=…)를 만들고, 회전 버튼으로 새 키를 발급한다.
  app.get('/api/design/capture-key', async () => ({ key: captureKey(), fixed: captureKeyIsFixed() }));
  app.post('/api/design/capture-key/rotate', async () => ({ key: rotateCaptureKey(), fixed: captureKeyIsFixed() }));

  app.delete('/api/design/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    await db.delete(designCaptures).where(eq(designCaptures.id, id));
    return reply.code(200).send({ ok: true });
  });

  // 북마클릿 본체 — 외부 앱 <script> 로 로드됨(인증 예외, 키는 src 쿼리로 전달)
  app.get('/design/bookmarklet.js', async (_req, reply) =>
    reply.type('text/javascript').header('cache-control', 'no-store').send(BOOKMARKLET_JS));

  // ─── Remote access (v4.5) ──────────────────────────────────────
  // coxpit DETECTS the user's own Tailscale and DRIVES serve/funnel — it never
  // hosts a relay or issues a coxpit-branded URL. Truth is read live from the
  // CLI each call (no DB state). Owner-only (behind the normal authGate).
  app.get('/api/remote', async () => remoteState(config.port));

  // Serve = tailnet-only HTTPS (safe by default) — no auth guard needed.
  app.post('/api/remote/serve', async (req) => {
    const b = (req.body ?? {}) as { on?: boolean };
    return setServe(config.port, b.on === true);
  });

  // Funnel = PUBLIC internet. Refuse to expose shells without a password:
  // Funnel has no Tailscale-side auth, so coxpit's basic auth is the only gate.
  app.post('/api/remote/funnel', async (req, reply) => {
    const b = (req.body ?? {}) as { on?: boolean };
    if (b.on === true && authIsOpen()) {
      return reply.code(409).send({ error: 'set an access key first', code: 'NO_AUTH' });
    }
    return setFunnel(config.port, b.on === true);
  });

  // ─── Task ──────────────────────────────────────────────────────
  app.get('/api/tasks', async (req) => {
    const q = (req.query ?? {}) as { repo?: string };
    if (q.repo) {
      const id = Number(q.repo);
      return { tasks: await db.select().from(tasks).where(eq(tasks.repoId, id)) };
    }
    return { tasks: await db.select().from(tasks) };
  });

  app.post('/api/tasks', async (req, reply) => {
    const b = (req.body ?? {}) as { repoId?: number; title?: string; prompt?: string; designCaptureId?: number; outputs?: unknown };
    const repoId = Number(b.repoId);
    const title = (b.title ?? '').trim();
    if (!repoId || !title) return reply.code(400).send({ error: 'repoId and title required' });
    const rp = await db.select().from(repos).where(eq(repos.id, repoId)).limit(1);
    if (!rp[0]) return reply.code(404).send({ error: 'repo not found' });
    let designCaptureId: number | null = null;
    if (b.designCaptureId) {
      const dc = await db.select().from(designCaptures).where(eq(designCaptures.id, Number(b.designCaptureId))).limit(1);
      if (!dc[0]) return reply.code(404).send({ error: 'design capture not found' });
      designCaptureId = dc[0].id;
    }
    // 산출물 계약(선택) — {answer,code,doc,page,file} 만 허용, 중복 제거, JSON 문자열로 저장.
    const outputs = normalizeOutputs(b.outputs);
    const ins = await db.insert(tasks).values({ repoId, title, prompt: b.prompt ?? '', designCaptureId, outputs: JSON.stringify(outputs) }).returning();
    return reply.code(201).send({ ok: true, task: ins[0] });
  });

  app.get('/api/tasks/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const tr = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!tr[0]) return reply.code(404).send({ error: 'not found' });
    const runs = await db.select().from(agentRuns).where(eq(agentRuns.taskId, id));
    return { task: tr[0], runs: runs.map((r) => ({ ...r, real: !!r.real })) };
  });

  // 태스크 이름 변경(=세션 이름 변경) + v6.0 S2 승격(repoId 재부모화).
  // 둘 다 선택 — title 만 보내던 기존 호출은 그대로 동작한다. repoId 는 "이 작업이 어느
  // 프로젝트 것인가"만 바꾼다: run 의 worktreePath 는 손대지 않으므로 터미널은 제 폴더에서 계속 돈다.
  app.patch('/api/tasks/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { title?: string; repoId?: unknown };
    const wantTitle = b.title !== undefined;
    const wantRepo = b.repoId !== undefined && b.repoId !== null;
    if (!wantTitle && !wantRepo) return reply.code(400).send({ error: 'title or repoId required' });

    const title = (b.title ?? '').trim();
    if (wantTitle) {
      if (!title) return reply.code(400).send({ error: 'title required' });
      if (title.length > 140) return reply.code(400).send({ error: 'title too long (max 140)' });
    }
    const tr = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    const task = tr[0];
    if (!task) return reply.code(404).send({ error: 'not found' });

    let repoId: number | undefined;
    if (wantRepo) {
      const wanted = Number(b.repoId);
      if (!Number.isInteger(wanted)) return reply.code(400).send({ error: 'repoId must be an integer' });
      const rr = await db.select().from(repos).where(eq(repos.id, wanted)).limit(1);
      const repo = rr[0];
      if (!repo) return reply.code(404).send({ error: 'repo not found' });
      // 승격은 한 방향이다 — 프로젝트로 나가는 길만 있고, Scratch 버킷으로 밀어 넣는 길은 없다.
      if (repo.kind === 'sessions') {
        return reply.code(400).send({
          error: 'cannot re-parent into the scratch bucket',
          code: 'SCRATCH_BUCKET',
          detail: 'the sessions bucket is not a project — pick a registered repo',
        });
      }
      repoId = repo.id;
    }
    const patch: { title?: string; repoId?: number } = {};
    if (wantTitle) patch.title = title;
    if (repoId !== undefined) patch.repoId = repoId;
    await db.update(tasks).set(patch).where(eq(tasks.id, id));
    const outTitle = wantTitle ? title : task.title;
    const outRepo = repoId ?? task.repoId;
    broadcast({ type: 'task', taskId: id, title: outTitle, repoId: outRepo });
    return { ok: true, title: outTitle, repoId: outRepo };
  });

  // ─── v6.0 Part W — WORK.md (작업의 공유 컨텍스트) ───────────────
  // 정본은 데몬 데이터 디렉터리(~/.coxpit/work/<taskId>.md)에 산다 — git 트리 밖이라
  // 어떤 worktree 의 diff 에도 뜨지 않고 브랜치가 갈려도 내용이 갈라지지 않는다.
  // 읽기·쓰기는 **기존 파일 뷰어**(/api/fs/read·write)가 그대로 맡는 것이 기본이다:
  // ~/.coxpit 은 기본 뷰어 루트(홈) 안이라 이미 통과한다(새 파일 창구를 만들지 않는다).
  // 여기 셋은 그 앞뒤만 맡는다 — ① 처음 열 때 빈 파일을 만들어 주고(POST),
  // ② COXPIT_DB/COXPIT_FILES_ROOT 조합 때문에 그 길이 막힌 경우의 대체 경로(GET/PUT).
  const WORK_DOC_MAX = 512 * 1024;
  const workTask = async (id: number) => (await db.select().from(tasks).where(eq(tasks.id, id)).limit(1))[0];

  app.post('/api/tasks/:id/work', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!(await workTask(id))) return reply.code(404).send({ error: 'task not found' });
    try {
      const path = ensureWorkDoc(id);
      // inRoot=true 면 클라이언트는 평소 쓰던 파일 뷰어 페인으로 그냥 연다.
      return { ok: true, path, inRoot: withinFilesRoot(path), size: workDocSize(id) };
    } catch (e: any) { return reply.code(500).send({ error: String(e?.message || e) }); }
  });

  app.get('/api/tasks/:id/work', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!(await workTask(id))) return reply.code(404).send({ error: 'task not found' });
    const path = workDocPath(id);
    const text = readWorkDoc(id);
    // 뷰어가 /api/fs/read 에서 받던 모양 그대로 — 같은 렌더러가 손 안 대고 붙는다.
    return { path, name: 'WORK.md', kind: 'md', size: Buffer.byteLength(text, 'utf8'), editable: true, text };
  });

  app.put('/api/tasks/:id/work', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { content?: string };
    if (typeof b.content !== 'string') return reply.code(400).send({ error: 'content required' });
    if (Buffer.byteLength(b.content, 'utf8') > WORK_DOC_MAX) return reply.code(400).send({ error: 'content exceeds edit cap (512KB)' });
    if (!(await workTask(id))) return reply.code(404).send({ error: 'task not found' });
    try {
      const { path, size } = writeWorkDoc(id, b.content);
      return { ok: true, path, name: 'WORK.md', size };
    } catch (e: any) { return reply.code(500).send({ error: String(e?.message || e) }); }
  });

  // 역할 이름(run.title) 상한 — 탭 한 칸에 들어가는 길이. 작업 이름(140)보다 짧게 둔다.
  const RUN_TITLE_MAX = 60;

  // N개의 에이전트 run 을 만들고 각자 오케스트레이션 시작(fire-and-forget).
  app.post('/api/tasks/:id/run', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { agent?: string; count?: number; real?: boolean; model?: string; title?: string; inPlace?: boolean };
    const tr = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    const task = tr[0];
    if (!task) return reply.code(404).send({ error: 'task not found' });
    const rp = await db.select().from(repos).where(eq(repos.id, task.repoId)).limit(1);
    if (!rp[0]) return reply.code(404).send({ error: 'repo missing' });

    const count = Math.max(1, Math.min(8, Number(b.count) || 1));
    // 미지의 값은 기본 프로바이더로 정규화(런처 조작·API 오타 방어)
    const agent = getProvider(b.agent).id;
    // 모델 지정(선택) — 셸 안전 문자만, 빈값 = CLI 기본
    const model = (b.model ?? '').trim();
    if (model && (model.length > 64 || !/^[\w.\-:/]*$/.test(model))) {
      return reply.code(400).send({ error: 'invalid model name' });
    }
    // v6.0 T4 — 역할 이름(선택). 작업 안에서 이 run 이 무엇인지(구현·기타). 빈값 = 프로바이더 이름으로 표시.
    const title = (b.title ?? '').trim().slice(0, RUN_TITLE_MAX);
    // v6.0 P — 격리는 선택이다. in-place = repo 체크아웃 공유(순차) · worktree = 병렬(나중에 머지).
    const inPlace = b.inPlace === true;
    if (inPlace && count > 1) {
      return reply.code(400).send({
        error: 'IN_PLACE_FANOUT',
        detail: 'in-place is sequential — one agent per checkout (count must be 1). launch in a worktree to fan out.',
      });
    }
    // P3 — 한 체크아웃에 에이전트 둘은 서로를 덮어쓴다. 만들기 **전에** 막고 이유를 말한다.
    if (inPlace) {
      const busy = await liveInPlaceRun(task.repoId);
      if (busy !== null) {
        return reply.code(409).send({
          error: 'IN_PLACE_BUSY',
          detail: `r${busy} is already working in this checkout — steer it, or launch in a worktree`,
        });
      }
    }
    // dry/real 은 run 의 성질이다 — 만들 때부터 각인한다(v5.28 H1). body 가 말이 없으면
    // launchRun 이 쓰게 될 그 기본값(config.agent.real)을 그대로 쓴다: 행과 명령이 갈리면 안 된다.
    const useReal = b.real === undefined ? config.agent.real : !!b.real;
    const created: Array<typeof agentRuns.$inferSelect> = [];
    for (let i = 0; i < count; i++) {
      const ins = await db.insert(agentRuns)
        .values({ taskId: id, machineId: rp[0].machineId, agent, model, title, inPlace, status: 'pending', real: useReal })
        .returning();
      created.push(ins[0]!);
    }
    // 보드가 taskId 를 알도록 생성 브로드캐스트 후 백그라운드 시작.
    for (const r of created) {
      broadcast({ type: 'run', runId: r.id, taskId: id, status: 'pending', agent, title, inPlace, real: useReal, branch: '', filesChanged: 0 });
      void launchRun(r.id, b.real);
    }
    return reply.code(202).send({ ok: true, runs: created.map((r) => ({ id: r.id, status: r.status })) });
  });

  // AI 리뷰 — 심판 에이전트가 run diff 들을 읽고 접근/장단점/추천을 요약.
  app.post('/api/tasks/:id/review', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { real?: boolean };
    const tr = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!tr[0]) return reply.code(404).send({ error: 'task not found' });
    const res = await reviewTask(id, b.real === true);
    if (!res.ok) return reply.code(422).send(res);
    return res;
  });

  // 비교 뷰 — 태스크의 모든 run + 각 diff 를 한 방에 (승자 고르기용).
  app.get('/api/tasks/:id/compare', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const tr = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!tr[0]) return reply.code(404).send({ error: 'task not found' });
    const trs = await db.select().from(agentRuns).where(eq(agentRuns.taskId, id));
    const runsOut = [];
    for (const r of trs) {
      const d = await getRunDiff(r.id);
      runsOut.push({ ...r, real: !!r.real, diff: d.ok ? d.diff : '', stat: d.ok ? d.stat : d.stat });
    }
    return { task: tr[0], runs: runsOut };
  });

  // 태스크 닫기 — 살아있는 run 중지 후 소속 run 전체 worktree/브랜치 정리.
  app.post('/api/tasks/:id/close', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { force?: boolean };
    const tr = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    if (!tr[0]) return reply.code(404).send({ error: 'task not found' });
    // Close 가드 — 아직 살릴 곳 없는 산출물(미머지·미export·무PR)이 있으면 확인 요구.
    if (!b.force) {
      const atRisk = await taskCloseRisk(id);
      if (atRisk.length) return reply.code(409).send({ error: 'unmerged output', atRisk });
    }
    const trs = await db.select().from(agentRuns).where(eq(agentRuns.taskId, id));

    let anyStopped = false;
    for (const r of trs) {
      if ((await stopRun(r.id)).ok) anyStopped = true;
    }
    // SIGTERM 직후 worktree 파일 잠금이 풀리도록 잠깐 양보
    if (anyStopped) await new Promise((res) => setTimeout(res, 400));

    const cleanups = [];
    for (const r of trs) cleanups.push({ runId: r.id, ...(await cleanupRun(r.id)) });

    await db.update(tasks).set({ status: 'closed', closedAt: new Date() }).where(eq(tasks.id, id));
    // 작업이 닫히면 그 작업의 WORK.md 도 같이 사라진다(W1) — 공유 컨텍스트는 작업의 수명을 산다.
    removeWorkDoc(id);
    broadcast({ type: 'task', taskId: id, status: 'closed' });
    return { ok: true, taskId: id, cleanups };
  });

  // ─── Run ───────────────────────────────────────────────────────
  app.get('/api/runs/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const events = await db.select().from(agentEvents).where(eq(agentEvents.runId, id));
    return { run: { ...rr[0], real: !!rr[0].real }, events };
  });

  // v6.0 T4 — run 의 역할 이름 변경(탭 더블클릭). title 만 받는다.
  // (세션 버킷 run 은 지금까지처럼 태스크 이름을 바꾼다 — 클라이언트가 갈라 부른다.)
  app.patch('/api/runs/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { title?: unknown };
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (!title) return reply.code(400).send({ error: 'title required' });
    if (title.length > RUN_TITLE_MAX) return reply.code(400).send({ error: `title too long (max ${RUN_TITLE_MAX})` });
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    await db.update(agentRuns).set({ title }).where(eq(agentRuns.id, id));
    // status 를 싣지 않는다 — 이름 변경은 정착 이벤트가 아니다(보드의 settle 알림을 깨우지 않게).
    broadcast({ type: 'run', runId: id, taskId: rr[0].taskId, title });
    return { ok: true, title };
  });

  app.post('/api/runs/:id/cleanup', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await cleanupRun(id);
    return res;
  });

  // 세션 삭제(tmux 종료 + 레코드 제거, 폴더 보존). sessions 버킷 run 에만 허용.
  app.delete('/api/runs/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    const res = await deleteSession(id);
    if (!res.ok) return reply.code(res.detail === 'not found' ? 404 : 400).send({ error: res.detail });
    return res;
  });

  // v5.1 Part C foundation — resolve the land target + base drift for a run.
  // ?fetch=1 refreshes the remote first (network) so ahead/behind are current.
  app.get('/api/runs/:id/land-target', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'bad id' });
    const doFetch = ((req.query ?? {}) as { fetch?: string }).fetch === '1';
    return await landTarget(id, { fetch: doFetch });
  });

  // v5.1 A1 — conflict preview: what would conflict if this run landed on the target (merge-tree,
  // read-only). ?fetch=1 refreshes origin first; ?target=origin/x overrides the resolved target.
  app.get('/api/runs/:id/merge/preview', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'bad id' });
    const q = (req.query ?? {}) as { fetch?: string; target?: string };
    return await mergePreview(id, { fetch: q.fetch === '1', target: q.target && q.target.trim() ? q.target.trim() : undefined });
  });

  // 승자 run 머지 — run 브랜치를 repo 기본 브랜치로.
  app.post('/api/runs/:id/merge', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await mergeRun(id);
    if (!res.ok) return reply.code(409).send(res);
    // 내려앉은 그 호흡에 머지된 base 를 검증한다(v5.28 J1). verifyCmd 가 없으면 status ''(no-op),
    // 실패해도 머지는 되돌리지 않는다 — 보고만 한다.
    const tr = await db.select().from(tasks).where(eq(tasks.id, rr[0].taskId)).limit(1);
    const verify = tr[0] ? await verifyBase(tr[0].repoId) : { status: '', output: '' };
    return { ...res, verify };
  });

  // 후속 지시(steer) — 정착한 run 을 같은 세션(--resume)·같은 worktree 로 계속.
  app.post('/api/runs/:id/steer', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { message?: string; mode?: string };
    const message = (b.message ?? '').trim();
    if (!message) return reply.code(400).send({ error: 'message required' });
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await steerRun(id, message, b.mode === 'ask' ? 'ask' : 'work');
    if (!res.ok) return reply.code(409).send(res);
    return reply.code(202).send(res);
  });

  // 세션 대화 로그(Claude Code JSONL) — 뷰어의 "대화" 모드. 읽기 전용.
  app.get('/api/runs/:id/chat', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    return await getSessionChat(id);
  });

  // tmux 스크롤백 스냅샷 — 모바일 히스토리 오버레이(위 내용 읽기)용. 읽기 전용.
  app.get('/api/runs/:id/scrollback', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const q = (req.query ?? {}) as { lines?: string };
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await getScrollback(id, Number(q.lines) || 0);   // lines 없으면 히스토리 전체
    if (!res.ok) return reply.code(422).send(res);
    return res;
  });

  // 살아 있는 run 의 tmux 에 한 줄 써 넣기 — 위 scrollback 의 **쓰기 쌍둥이**.
  // "대기 중인 에이전트"에게 답하는 길이다(steer 는 정착한 run 전용이라
  // 프롬프트 앞에 서 있는 run 에는 쓸 수 없다). 보내는 것은 언제나 사람이 고른 문자열이다 —
  // 서버는 에이전트의 질문을 읽지도, 답을 고르지도 않는다.
  // 세션이 없으면(정리됐거나 애초에 없음) 409, 모르는 run 은 404.
  app.post('/api/runs/:id/input', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    const b = (req.body ?? {}) as { text?: string };
    const text = String(b.text ?? '');
    if (!text.trim()) return reply.code(400).send({ error: 'text required' });
    if (text.length > 4000) return reply.code(400).send({ error: 'text too long (max 4000)' });
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await sendRunInput(id, text);
    if (!res.ok) return reply.code(409).send(res);
    return res;
  });

  // 페인이 지금 서 있는 폴더 (v5.28 D-fix) — 터미널이 찍은 상대경로를 무엇 기준으로 풀지.
  // 못 알아내면 200 + { ok:false, pwd:'' } — 클라이언트가 worktree 로 폴백한다(지어낸 경로는 없다).
  app.get('/api/runs/:id/pwd', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    return await getRunPwd(id);
  });

  // ─── 무엇이 듣고 있나 (v5.28 B) — 증거만 보이고, 판정하지 않는다 ──────────────
  // 이 페인 체크아웃이 남긴 LISTEN 소켓 + 언제부터 떠 있는지(etime). stale 판정은 없다.
  // pwd 는 §D-fix 의 getRunPwd(페인이 지금 서 있는 폴더) 를 그대로 쓰고, 못 알아내면
  // worktree 로 물러선다 — 그러면 underPane 은 그 기준으로 읽힌다(기준을 응답에 같이 싣는다).
  app.get('/api/runs/:id/listeners', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    const run = rr[0];
    if (!run) return reply.code(404).send({ error: 'not found' });
    const mr = await db.select().from(machines).where(eq(machines.id, run.machineId)).limit(1);
    const m = mr[0];
    if (!m) return reply.code(404).send({ error: 'machine gone' });
    const live = await getRunPwd(id);
    const pwd = live.pwd || run.worktreePath || '';
    const res = await scanListeners(m, { pwd });
    // 수동 포착 — Part A 가 이미 모으고 있는 꼬리를 한 번 훑을 뿐(탭을 더 달지 않는다).
    return { ...res, machine: m.slug, pwd, spotted: spottedPorts(id) };
  });

  // 머신 + 포트 겨냥 조회 — "8210 은 누가 물고 있나". 어디서 왔든 그대로 보여준다.
  // 주의: 파라미터 이름은 위의 `/api/machines/:slug` 와 같은 자리라 `:slug` 로 맞춘다(라우터 충돌 회피).
  //    값은 slug 또는 숫자 id 둘 다 받는다.
  const findMachine = async (key: string) => {
    const bySlug = await db.select().from(machines).where(eq(machines.slug, key)).limit(1);
    if (bySlug[0]) return bySlug[0];
    const n = Number(key);
    if (!Number.isInteger(n)) return null;
    const byId = await db.select().from(machines).where(eq(machines.id, n)).limit(1);
    return byId[0] ?? null;
  };

  app.get('/api/machines/:slug/port/:port', async (req, reply) => {
    const { slug, port } = req.params as { slug: string; port: string };
    const m = await findMachine(slug);
    if (!m) return reply.code(404).send({ error: 'machine not found' });
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return reply.code(400).send({ error: 'port must be 1..65535' });
    const res = await scanPort(m, p);
    return { ...res, machine: m.slug, port: p };
  });

  // 정확히 그 pid 하나만, 이 머신에서만. 가드는 **서버 쪽**이다(클라이언트를 믿지 않는다):
  //   ① pid 1 거부 ② 데몬 자신 거부(로컬) ③ **지금 다시 훑은 목록에 없으면 거부**.
  //   ③ 이 있어서 이건 "임의 pid kill 엔드포인트"가 아니다 — 사람이 본 그 행만 죽는다.
  // "포트 위 전부 죽이기" 같은 편의는 두지 않는다(무관한 프로세스를 같이 데려간다).
  app.post('/api/machines/:slug/kill', async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const m = await findMachine(slug);
    if (!m) return reply.code(404).send({ error: 'machine not found' });
    const b = (req.body ?? {}) as { pid?: unknown };
    const pid = Math.floor(Number(b.pid));
    if (!Number.isInteger(pid) || pid <= 0) return reply.code(400).send({ error: 'pid must be a positive integer' });
    if (pid === 1) return reply.code(403).send({ error: 'refused: pid 1 is init' });
    const isLocal = m.kind === 'local' || (m.address ?? '') === '';
    if (isLocal && pid === process.pid) return reply.code(403).send({ error: 'refused: that is the coxpit daemon itself' });
    // 지금 다시 훑는다 — 목록에 없는 pid 는 사람이 본 적 없는 pid 다.
    dropListenerCache(m.slug);
    const fresh = await scanListeners(m);
    const row = fresh.listeners.find((l) => l.pid === pid);
    if (!row) {
      return reply.code(409).send({
        error: 'refused: that pid is not listening on this machine right now',
        detail: fresh.note || 're-scan found no such listener — nothing was signalled',
      });
    }
    const r = await killPid(m, pid);
    return reply.code(r.ok ? 200 : 409).send({ ...r, pid, port: row.port, machine: m.slug });
  });

  // 수동 재검증 — repo.verifyCmd 를 이 run 의 worktree 에서 다시 실행(정착 자동검증과 동일 경로).
  app.post('/api/runs/:id/verify', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await verifyRun(id);
    if (!res.ok) return reply.code(409).send(res);
    return reply.code(202).send(res);
  });

  // base 동기화 — 오래 사는 세션 worktree 에 base 최신 머지.
  app.post('/api/runs/:id/sync', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await syncRun(id);
    if (!res.ok) return reply.code(409).send(res);
    return res;
  });

  // Workbench — 인터랙티브 작업방(에이전트 없음). root=true 면 repo 실체 체크아웃(최상위)에 tmux, 아니면 격리 worktree.
  app.post('/api/workbench', async (req, reply) => {
    const b = (req.body ?? {}) as { repoId?: number; title?: string; root?: boolean };
    const repoId = Number(b.repoId);
    if (!repoId) return reply.code(400).send({ error: 'repoId required' });
    const res = await openWorkbench(repoId, (b.title ?? '').trim(), b.root === true);
    if (!res.ok) return reply.code(422).send(res);
    return reply.code(201).send(res);
  });

  // ── 시크릿 볼트 — 세션 tmux 에 env 로 주입(API 키 프롬프트 제거). owner 전용. ──
  // GET 은 값 전체를 절대 반환하지 않음(이름 + 끝 4자 힌트만).
  app.get('/api/secrets', async () => {
    const rows = await db.select().from(secrets);
    return { secrets: rows.map((s) => ({ name: s.name, hint: s.value ? '••••' + s.value.slice(-4) : '(empty)' })) };
  });
  app.post('/api/secrets', async (req, reply) => {
    const b = (req.body ?? {}) as { name?: string; value?: string };
    const name = (b.name ?? '').trim();
    const value = String(b.value ?? '');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return reply.code(400).send({ error: 'invalid env var name (A-Z, 0-9, _)' });
    if (value.length > 8192) return reply.code(400).send({ error: 'value too long (max 8192)' });
    const existing = await db.select().from(secrets).where(eq(secrets.name, name)).limit(1);
    if (existing[0]) await db.update(secrets).set({ value }).where(eq(secrets.name, name));
    else await db.insert(secrets).values({ name, value });
    return { ok: true, name };
  });
  app.delete('/api/secrets/:name', async (req, reply) => {
    const name = String((req.params as { name: string }).name);
    await db.delete(secrets).where(eq(secrets.name, name));
    return reply.code(200).send({ ok: true });
  });

  // 자유 세션 — 임의 폴더에서 tmux 셸(프로젝트 비소속, 가상 Sessions 버킷).
  app.post('/api/session', async (req, reply) => {
    const b = (req.body ?? {}) as { machineSlug?: string; path?: string; title?: string };
    const machineSlug = (b.machineSlug ?? '').trim();
    const path = (b.path ?? '').trim();
    if (!machineSlug || !path) return reply.code(400).send({ error: 'machineSlug and path required' });
    const res = await openSessionAt(machineSlug, path, (b.title ?? '').trim());
    if (!res.ok) return reply.code(422).send(res);
    return reply.code(201).send(res);
  });

  // Plan fan-out — 목표 하나 → 플래너가 태스크 분해 → 전부 자동 발사.
  // (real 플래너는 repo 를 읽고 계획하느라 1~3분 걸릴 수 있음 — 클라이언트는 대기)
  app.post('/api/plan', async (req, reply) => {
    const b = (req.body ?? {}) as { repoId?: number; goal?: string; real?: boolean };
    const repoId = Number(b.repoId);
    const goal = (b.goal ?? '').trim();
    if (!repoId || !goal) return reply.code(400).send({ error: 'repoId and goal required' });
    if (goal.length > 4000) return reply.code(400).send({ error: 'goal too long' });
    const res = await planFanout(repoId, goal, b.real === true);
    if (!res.ok) return reply.code(422).send(res);
    return reply.code(202).send(res);
  });

  // ─── Goal workroom (v4.6 L1) — 한 그룹(goal/swarm)을 한 방에서 몰기 ────────
  // steerable = 정착(done/failed/stopped) + sessionId 보유 + worktree 살아있음.
  // (steerRun 전제 그대로 — 라이브 run 은 steer 불가, 드라이런은 세션 없음.)
  const groupRuns = async (groupId: number): Promise<{
    group: typeof taskGroups.$inferSelect;
    rows: Array<{ run: typeof agentRuns.$inferSelect; task: typeof tasks.$inferSelect }>;
  } | null> => {
    const gr = await db.select().from(taskGroups).where(eq(taskGroups.id, groupId)).limit(1);
    if (!gr[0]) return null;
    const gts = await db.select().from(tasks).where(eq(tasks.groupId, groupId));
    const rows: Array<{ run: typeof agentRuns.$inferSelect; task: typeof tasks.$inferSelect }> = [];
    for (const t of gts) {
      const trs = await db.select().from(agentRuns).where(eq(agentRuns.taskId, t.id));
      for (const run of trs) rows.push({ run, task: t });
    }
    rows.sort((a, b) => a.run.id - b.run.id);
    return { group: gr[0], rows };
  };
  const isSteerable = (r: typeof agentRuns.$inferSelect): boolean =>
    !isRunLive(r.id) && ['done', 'failed', 'stopped'].includes(r.status) && !!r.sessionId && !!r.worktreePath;

  // B1 — 애그리게이트 뷰(방의 chips + 최근 타임라인). 페이로드 다이어트: 최근 200 이벤트만.
  app.get('/api/groups/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const g = await groupRuns(id);
    if (!g) return reply.code(404).send({ error: 'group not found' });
    const runs = g.rows.map(({ run, task }) => ({
      runId: run.id, taskId: task.id, title: task.title, status: run.status,
      agent: run.agent, model: run.model, branch: run.branch, filesChanged: run.filesChanged,
      real: !!run.real,
      live: isRunLive(run.id), steerable: isSteerable(run),
      // 수렴 콕핏 결정 행용: 태스크 닫힘 여부 + worktree 생존(터미널 가드·머지 가능성 판단).
      taskStatus: task.status, hasWorktree: !!run.worktreePath,
    }));
    const runIds = g.rows.map((x) => x.run.id);
    // 이벤트: 그룹 run 전체에서 최근 200개(id 순, 오래된 것 먼저 — 방 피드는 append-only).
    const evs = runIds.length
      ? (await db.select().from(agentEvents).where(inArray(agentEvents.runId, runIds)))
          .sort((a, b) => a.id - b.id).slice(-200)
      : [];
    return {
      group: { id: g.group.id, kind: g.group.kind, title: g.group.title, coordSessionId: g.group.coordSessionId },
      runs,
      events: evs.map((e) => ({ runId: e.runId, kind: e.kind, payload: e.payload, ts: e.ts })),
    };
  });

  // v5.1 A3 — sibling overlap: which files 2+ runs in the group both touch + suggested land order.
  // Read-only, on-demand (shells git per run) — never on the fleet-poll path.
  app.get('/api/groups/:id/overlap', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isFinite(id)) return reply.code(400).send({ error: 'bad id' });
    return await groupOverlap(id);
  });

  // B2 — "＋ New attempt": 그룹에 새 시도(들)를 발사. repo 는 그룹의 기존 태스크에서 상속.
  app.post('/api/groups/:id/spawn', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { title?: string; prompt?: string; count?: number; real?: boolean };
    const prompt = (b.prompt ?? '').trim();
    if (!prompt) return reply.code(400).send({ error: 'prompt required' });
    const g = await groupRuns(id);
    if (!g) return reply.code(404).send({ error: 'group not found' });
    if (!g.rows[0]) return reply.code(409).send({ error: 'group has no tasks to inherit a repo from' });
    const repoId = g.rows[0].task.repoId; // 형제는 같은 repo 를 공유
    const title = (b.title ?? '').trim() || prompt.slice(0, 40);
    const count = Math.max(1, Math.min(5, Number(b.count) || 1));
    const created: Array<{ id: number; title: string; runId: number }> = [];
    for (let i = 0; i < count; i++) {
      created.push(await launchGroupTask(id, repoId, title, prompt, b.real === true));
    }
    return reply.code(201).send({ ok: true, tasks: created });
  });

  // B3 — "→ Broadcast": 그룹의 정착·steerable run 전부에 후속 지시. 라이브/드라이는 정직하게 skip.
  app.post('/api/groups/:id/steer', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { message?: string; mode?: string };
    const message = (b.message ?? '').trim();
    if (!message) return reply.code(400).send({ error: 'message required' });
    const g = await groupRuns(id);
    if (!g) return reply.code(404).send({ error: 'group not found' });
    const mode = b.mode === 'ask' ? 'ask' : 'work';
    let steered = 0;
    const skipped: Array<{ runId: number; reason: string }> = [];
    let running = 0, noSession = 0;
    // 그룹 규모가 작아 순차 for 루프로 충분(폭주 fan-out 없음).
    for (const { run } of g.rows) {
      const res = await steerRun(run.id, message, mode);
      if (res.ok) { steered++; continue; }
      skipped.push({ runId: run.id, reason: res.detail });
      if (/still running/.test(res.detail)) running++;
      else if (/no agent session/.test(res.detail)) noSession++;
    }
    const parts = [`${steered} steered`];
    if (running) parts.push(`${running} still running (steer after they settle)`);
    if (noSession) parts.push(`${noSession} no session`);
    const otherSkips = skipped.length - running - noSession;
    if (otherSkips > 0) parts.push(`${otherSkips} skipped`);
    return { ok: true, steered, skipped, detail: parts.join(' · ') };
  });
  // NOTE(v4.6): queuing a broadcast to apply to running runs once they settle is
  // explicitly out of scope for L1 — running runs are reported as skipped, not queued.

  // B4 (L2) — "? Ask": 그룹 스코프 읽기 전용 코디네이터. run 발사·steer·파일 쓰기 절대 없음.
  // askGroupCoordinator 는 getRunDiff(읽기)와 텍스트 반환뿐 — launch/steer/write 경로를 부르지 않는다.
  app.post('/api/groups/:id/ask', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { message?: string; real?: boolean };
    const message = (b.message ?? '').trim();
    if (!message) return reply.code(400).send({ error: 'message required' });
    const g = await groupRuns(id);
    if (!g) return reply.code(404).send({ error: 'group not found' });
    const res = await askGroupCoordinator(id, message, b.real === true);
    if (!res.ok) return reply.code(422).send({ error: res.detail });
    return { ok: true, answer: res.answer };
  });

  // 통합 — 여러 run(태스크 무관)을 base 에 순차 머지, 충돌은 통합 에이전트 자동 발사.
  app.post('/api/integrate', async (req, reply) => {
    const b = (req.body ?? {}) as { runIds?: number[]; real?: boolean };
    const ids = (b.runIds ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (!ids.length) return reply.code(400).send({ error: 'runIds required' });
    if (ids.length > 20) return reply.code(400).send({ error: 'too many runs (max 20)' });
    const results = await integrateRuns(ids, b.real);
    return {
      ok: true,
      merged: results.filter((r) => r.status === 'merged').length,
      conflicts: results.filter((r) => r.status === 'conflict').length,
      skipped: results.filter((r) => r.status === 'skipped').length,
      results,
    };
  });

  // 결과 파일 회수 — 머지 없이 worktree 산출물만 지정 폴더로 복사(조회성 태스크).
  app.post('/api/runs/:id/export', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as { dest?: string };
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await exportRun(id, b.dest);
    if (!res.ok) return reply.code(409).send(res);
    return res;
  });

  // PR 모드 — run 브랜치 push + gh pr create.
  app.post('/api/runs/:id/pr', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await prRun(id);
    if (!res.ok) return reply.code(409).send(res);
    return res;
  });

  // v5.1 step 5 — resolve a conflicting land in-app: coxpit prepares the conflict state, the run's
  // own agent edits the markers, then it commits/pushes/PRs automatically when clean.
  app.post('/api/runs/:id/land/resolve', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const res = await startLandResolve(id);
    if (!res.ok) return reply.code(409).send(res);
    return res;
  });

  // 실행 중 run 중지(SIGTERM) — close 핸들러가 stopped 로 봉인.
  app.post('/api/runs/:id/stop', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    return stopRun(id);
  });

  // run worktree 의 변경 diff(tracked + untracked)
  app.get('/api/runs/:id/diff', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    return getRunDiff(id);
  });

  // Doc 모드 — 변경된 문서(md/html) 내용째 (렌더 뷰). worktree 라이브 → 스냅샷 폴백.
  app.get('/api/runs/:id/docs', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const { docs, source } = await loadRunDocs(id);
    return { ok: true, docs, source };
  });

  // ─── 산출물 계약(v4.7 P1) — 카드 목록 · 뷰어 콘텐츠 · 파일 바이트 ──
  // 카드 목록: computeRunOutputs 로 병합(매니페스트+git status+answer). 404 = run 없음.
  app.get('/api/runs/:id/outputs', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const outputs = await computeRunOutputs(id);
    return { outputs };
  });

  // 뷰어 콘텐츠: answer/doc → md, page → html(둘 다 loadRunDocs 폴백 재사용).
  // code 는 별도 콘텐츠 없음 — 클라이언트가 기존 /api/runs/:id/diff 를 재사용한다.
  app.get('/api/runs/:id/output', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const q = (req.query ?? {}) as { type?: string; path?: string };
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const type = (q.type ?? '').trim();
    if (type === 'answer') {
      const cards = await computeRunOutputs(id);
      const has = cards.some((c) => c.type === 'answer' && c.present);
      const content = has ? (rr[0].exitSummary || '') : '';
      // answer 본문은 result 이벤트가 원천 — exitSummary 는 그 클립(≤500자)이라 여기선 이벤트 우선.
      const evs = await db.select().from(agentEvents).where(eq(agentEvents.runId, id));
      let answer = content;
      for (let i = evs.length - 1; i >= 0; i--) {
        if (evs[i]!.kind !== 'result') continue;
        try { const o = JSON.parse(evs[i]!.payload) as { result?: string }; if (typeof o.result === 'string' && o.result.trim()) { answer = o.result.trim(); break; } } catch { /* skip */ }
      }
      return { kind: 'md', content: answer };
    }
    if (type === 'doc' || type === 'page') {
      const wantKind = type === 'doc' ? 'md' : 'html';
      const { docs } = await loadRunDocs(id); // worktree→snapshot 폴백 내장
      const path = (q.path ?? '').trim();
      const doc = path ? docs.find((d) => d.path === path) : docs.find((d) => d.kind === wantKind);
      if (!doc) return reply.code(404).send({ error: 'output not found' });
      return { kind: doc.kind === 'html' ? 'html' : 'md', content: doc.content };
    }
    if (type === 'code') {
      // code 는 콘텐츠 뷰어가 없다 — 컬러 diff 는 클라이언트가 /api/runs/:id/diff 로 재사용.
      return { kind: 'diff', diffUrl: `/api/runs/${id}/diff` };
    }
    return reply.code(400).send({ error: 'type must be one of answer|doc|page|code' });
  });

  // 파일 바이트(NEW · 보안 임계) — 이미지/바이너리 미리보기용 raw bytes.
  // 가드: worktree 루트 기준으로 path 를 해석하고, realpath 가 worktree 밖으로
  // 벗어나면(.. / 절대경로 / 심볼릭링크 탈출) 거부. 크기 상한 ~10MB. worktree 소멸 후 404.
  const FILE_MAX = 10 * 1024 * 1024;
  app.get('/api/runs/:id/file', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const q = (req.query ?? {}) as { path?: string };
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    const run = rr[0];
    if (!run) return reply.code(404).send({ error: 'not found' });
    const rel = (q.path ?? '').trim();
    if (!rel) return reply.code(400).send({ error: 'path required' });
    // 절대경로 즉시 거부(worktree 밖 강제)
    if (rel.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rel)) return reply.code(400).send({ error: 'path must be relative' });
    if (!run.worktreePath) return reply.code(404).send({ error: 'no worktree' });

    // 원격 머신 파일은 데몬 파일시스템에 없다 — export 와 동일하게 로컬 전용.
    const mr = await db.select().from(machines).where(eq(machines.id, run.machineId)).limit(1);
    const mach = mr[0];
    const isRemote = !!mach && mach.kind !== 'local' && (mach.address ?? '') !== '';
    if (isRemote) return reply.code(400).send({ error: 'remote file preview not supported' });

    // worktree 루트를 realpath 로 정규화(심링크 해소된 canonical base).
    let rootReal: string;
    try { rootReal = await realpath(run.worktreePath); }
    catch { return reply.code(404).send({ error: 'worktree gone' }); }
    // 요청 경로 = 루트에 join 후 realpath — 심링크 탈출까지 잡는다.
    const joined = presolve(rootReal, rel);
    let targetReal: string;
    try { targetReal = await realpath(joined); }
    catch { return reply.code(404).send({ error: 'file not found' }); }
    // realpath 결과가 worktree 루트 하위가 아니면 탈출 — 거부.
    const rootWithSep = rootReal.endsWith(psep) ? rootReal : rootReal + psep;
    if (targetReal !== rootReal && !targetReal.startsWith(rootWithSep)) {
      return reply.code(403).send({ error: 'path escapes the worktree' });
    }
    let st;
    try { st = await stat(targetReal); } catch { return reply.code(404).send({ error: 'file not found' }); }
    if (!st.isFile()) return reply.code(404).send({ error: 'not a file' });
    if (st.size > FILE_MAX) return reply.code(413).send({ error: 'file too large (>10MB)' });
    const buf = await readFile(targetReal);
    return reply.type(contentTypeFor(rel)).send(buf);
  });

  // ─── 에이전트 셀프 오케스트레이션 (run 별 Bearer 토큰 — authGate 예외, 여기서 자체 검증) ──
  const agentAuth = (req: { headers: { authorization?: string } }): number | null => {
    const h = req.headers.authorization ?? '';
    if (!h.startsWith('Bearer ')) return null;
    return resolveAgentToken(h.slice(7).trim());
  };

  app.post('/api/agent/subtasks', async (req, reply) => {
    const rid = agentAuth(req);
    if (rid == null) return reply.code(401).send({ error: 'invalid agent token' });
    const b = (req.body ?? {}) as { title?: string; prompt?: string; count?: number };
    if (!b.title?.trim() || !b.prompt?.trim()) return reply.code(400).send({ error: 'title and prompt required' });
    const r = await spawnSubtasks(rid, b.title.trim(), b.prompt, Number(b.count) || 1);
    if (!r.ok) return reply.code(409).send({ error: r.detail });
    return reply.code(201).send(r);
  });

  app.get('/api/agent/subtasks', async (req, reply) => {
    const rid = agentAuth(req);
    if (rid == null) return reply.code(401).send({ error: 'invalid agent token' });
    return { subtasks: await listSubtasks(rid) };
  });

  // ─── GitHub 이슈/PR → 태스크 초안 (자동 발사 아님 — 사람이 검토 후 Run fleet) ──
  app.post('/api/tasks/from-github', async (req, reply) => {
    const b = (req.body ?? {}) as { url?: string };
    const m = (b.url ?? '').trim().match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(issues|pull)\/(\d+)/);
    if (!m) return reply.code(400).send({ error: 'expected a github.com issue or pull request URL' });
    const [, owner, repo, kind, num] = m as unknown as [string, string, string, 'issues' | 'pull', string];
    const isPr = kind === 'pull';
    let title = '', body = '';
    // gh CLI 우선(사설 repo 는 gh 인증이 필요) — 없거나 실패하면 공개 API 폴백
    const local = { slug: 'local', kind: 'local', address: '', sshUser: '' };
    const ghCmd = `gh ${isPr ? 'pr' : 'issue'} view ${shq(b.url!.trim())} --json title,body`;
    const g = await runShellOn(local, `command -v gh >/dev/null 2>&1 && ${ghCmd}`, 20000);
    if (g.ok) {
      try { const j = JSON.parse(g.stdout) as { title?: string; body?: string }; title = j.title ?? ''; body = j.body ?? ''; } catch { /* fall through */ }
    }
    if (!title) {
      try {
        const r = await fetch(`https://api.github.com/repos/${owner}/${repo}/issues/${num}`, {
          headers: { 'user-agent': 'coxpit', accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(10000),
        });
        if (r.ok) { const j = await r.json() as { title?: string; body?: string }; title = j.title ?? ''; body = j.body ?? ''; }
      } catch { /* unreachable/private */ }
    }
    if (!title) return reply.code(502).send({ error: 'could not fetch it — private repo needs the gh CLI signed in on the daemon machine' });
    return {
      ok: true,
      title: `${repo}#${num} · ${title}`.slice(0, 140),
      prompt: `GitHub ${isPr ? 'pull request' : 'issue'}: ${b.url!.trim()}\n\n# ${title}\n\n${(body || '(no description)').slice(0, 6000)}\n\n---\nWork in this repository to address the ${isPr ? 'pull request' : 'issue'} above. Keep the change minimal and verifiable, and say how to verify it in your final summary.`,
    };
  });

  // ─── 읽기 전용 공유 링크 — 토큰 URL 이 곧 능력(스냅샷 뷰, 액션 없음) ──
  app.post('/api/runs/:id/share', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
    if (!rr[0]) return reply.code(404).send({ error: 'not found' });
    const ex = await db.select().from(shareLinks).where(eq(shareLinks.runId, id));
    if (ex[0]) return { ok: true, url: `/share/${ex[0].token}`, existing: true };
    const token = randomBytes(12).toString('base64url');
    await db.insert(shareLinks).values({ runId: id, token });
    return reply.code(201).send({ ok: true, url: `/share/${token}` });
  });

  app.delete('/api/runs/:id/share', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    await db.delete(shareLinks).where(eq(shareLinks.runId, id));
    return { ok: true };
  });

  app.get('/share/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    const sl = (await db.select().from(shareLinks).where(eq(shareLinks.token, token)).limit(1))[0];
    if (!sl) return reply.code(404).type('text/html').send('<!doctype html><meta charset="utf-8"><body style="background:#0b0d12;color:#8792a2;font-family:ui-monospace,monospace;padding:40px">share link not found or revoked</body>');
    const run = (await db.select().from(agentRuns).where(eq(agentRuns.id, sl.runId)).limit(1))[0];
    if (!run) return reply.code(404).send({ error: 'run gone' });
    const task = (await db.select().from(tasks).where(eq(tasks.id, run.taskId)).limit(1))[0];
    const evs = await db.select().from(agentEvents).where(eq(agentEvents.runId, run.id));
    const d = await getRunDiff(run.id).catch(() => ({ ok: false, diff: '', stat: '' }));
    const { docs } = await loadRunDocs(run.id);
    return reply.type('text/html').send(sharePageHTML(run, task?.title ?? `task ${run.taskId}`, evs, d.ok ? d.diff : '', docs));
  });

  // 라이브 스트림 좌석 — 오케스트레이터가 run/event 를 여기로 broadcast.
  app.get('/ws', { websocket: true }, (socket) => {
    addSink(socket);
    socket.send(JSON.stringify({ type: 'hello', name: 'coxpit-fleet', version: config.version }));
    socket.send(JSON.stringify({ type: 'presence', active: activeDevice() }));
    socket.on('message', (raw: Buffer) => {
      let m: { type?: string; active?: boolean; name?: string };
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.type !== 'presence') return;
      setPresence(socket, m);
      broadcast({ type: 'presence', active: activeDevice() });
    });
    socket.on('close', () => { removeSink(socket); setPresence(socket, null); broadcast({ type: 'presence', active: activeDevice() }); });
  });

  // 대화 세션(하네스) — 폰 앱의 대화 화면. 터미널 없이 claude 를 stream-json 으로 몬다(src/chat.ts).
  // direct: 이 맥의 테일스케일 주소(100.x). 폰이 ts.net 이름을 못 풀어 LA 경유(1초)로 다니던 것 → 앱이 이 주소를 기억해 두고 먼저 붙어 본다
  const directUrl = (): string | null => {
    const h = runtime.listenHost || config.host;
    const ip = h === '0.0.0.0' ? tailscaleIp() : /^100\./.test(h) ? h : null;
    return ip ? `http://${ip}:${config.port}` : null;
  };
  // update: 데몬 새 판이 있나(뒤처진 커밋 수, 1분 캐시). 앱이 맥 머리에 「● 새 판」을 보인다
  let behindCache: { at: number; behind: number | null } = { at: 0, behind: null };
  const behindNow = async (): Promise<number | null> => {
    if (Date.now() - behindCache.at < 60000) return behindCache.behind;
    behindCache = { at: Date.now(), behind: behindCache.behind };
    try { const v = await versionInfo(false); behindCache.behind = v.updatable ? v.behind : null; } catch { /* 모름 */ }
    return behindCache.behind;
  };
  app.get('/api/chats', async () => { void syncSessions(); return { chats: listChats(), direct: directUrl(), update: { behind: await behindNow() } }; });   // 맞추기는 뒤에서(목록은 바로)
  app.post('/api/chats/seen-all', async (req) => ({ ok: true, n: markSeenAll(Array.isArray((req.body as { ids?: unknown })?.ids) ? ((req.body as { ids: unknown[] }).ids).map(String) : undefined) }));
  app.post('/api/chats', async (req, reply) => {
    const b = (req.body ?? {}) as { cwd?: string; title?: string; runId?: number; create?: boolean; resume?: string; quiet?: boolean };
    try {
      // 맥에서 쓰던 coxpit 세션에 붙기 · 아니면 그 폴더에 새 coxpit 세션을 열고 붙기(둘 다 tmux 안의 claude 하나)
      if (b.runId != null) {
        const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, Number(b.runId))).limit(1);
        const r = rr[0]; if (!r) return reply.code(404).send({ error: 'run not found' });
        const tk = await db.select().from(tasks).where(eq(tasks.id, r.taskId)).limit(1);
        return reply.code(201).send({ chat: await adoptRun(r.id, b.title || r.title || tk[0]?.title || undefined) });
      }
      if (!b.cwd) return reply.code(400).send({ error: 'cwd required' });
      const c = await openTmuxChat(b.cwd, b.title, b.create === true, b.resume);
      return reply.code(201).send({ chat: b.quiet === true ? updateChat(c.id, { quiet: true }) : c });
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.get('/api/chats/:id', async (req, reply) => {
    const d = chatDetail((req.params as { id: string }).id);
    return d ?? reply.code(404).send({ error: 'not found' });
  });
  // 백그라운드 탭 「단계 전체」: 서브에이전트 하나의 맡긴 일 전문 · 단계 · 중간에 남긴 말 · 결과
  app.get('/api/chats/:id/agents/:aid', async (req, reply) => {
    const p = req.params as { id: string; aid: string };
    return agentDetail(p.id, p.aid) ?? reply.code(404).send({ error: 'not found' });
  });
  app.patch('/api/chats/:id', async (req, reply) => {
    try { return { chat: updateChat((req.params as { id: string }).id, (req.body ?? {}) as Record<string, string>) }; }
    catch { return reply.code(404).send({ error: 'not found' }); }
  });
  app.post('/api/chats/:id/send', async (req, reply) => {
    const id = (req.params as { id: string }).id; const bb = (req.body ?? {}) as { text?: string; cid?: string }; const text = String(bb.text ?? '');
    if (!getChat(id)) return reply.code(404).send({ error: 'not found' });
    try { await sendAny(id, text, bb.cid ? String(bb.cid).slice(0, 64) : undefined); return reply.code(202).send({ ok: true }); }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  // 앱에서 보낸 파일: 데이터 폴더 uploads/<날짜>/ 에 두고 경로를 돌려준다(앱이 그 경로를 말에 붙여 보낸다).
  // 저장소 폴더에 두지 않는다 — git 에 섞이지 않게.
  app.post('/api/chats/:id/upload', { bodyLimit: 36 * 1024 * 1024 }, async (req, reply) => {
    if (!getChat((req.params as { id: string }).id)) return reply.code(404).send({ error: 'not found' });
    const b = (req.body ?? {}) as { name?: string; dataB64?: string };
    if (!b.name || typeof b.dataB64 !== 'string') return reply.code(400).send({ error: 'name, dataB64 required' });
    const d = new Date(); const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const dir = pjoin(pdirname(presolve(process.env.COXPIT_DB || pjoin(homedir(), '.coxpit', 'coxpit.db'))), 'uploads', day);
    try {
      await mkdir(dir, { recursive: true });
      return await fsUploadFile(dir, b.name, Buffer.from(b.dataB64, 'base64'));
    } catch (e: any) { return reply.code(400).send({ error: String(e?.message || e) }); }
  });
  // 할 일 체크(폰 · 맥 앱이 같이 본다)
  app.post('/api/chats/:id/todo', async (req, reply) => {
    const b = (req.body ?? {}) as { text?: string; done?: boolean };
    try { return { todos: setTodo((req.params as { id: string }).id, String(b.text ?? ''), b.done === true).todos ?? {} }; }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  // 답에 나온 파일을 앱에서 연다(홈 안 · 숨김 폴더 밖만). 상대 경로는 그 대화 폴더 기준
  app.get('/api/chats/:id/file', async (req, reply) => {
    const m = getChat((req.params as { id: string }).id); if (!m) return reply.code(404).send({ error: 'not found' });
    try {
      const f = await chatFile(m.cwd, String((req.query as { path?: string }).path ?? ''));
      return reply.type(f.mime).header('x-file-name', encodeURIComponent(f.name)).header('x-file-path', encodeURIComponent(f.path)).send(f.buf);
    } catch (e) { return reply.code(404).send({ error: (e as Error).message }); }
  });
  // 그 대화 폴더에서 최근 바뀐 파일(세션 폴더 보기)
  app.get('/api/chats/:id/recent', async (req, reply) => {
    const m = getChat((req.params as { id: string }).id); if (!m) return reply.code(404).send({ error: 'not found' });
    return { cwd: m.cwd, files: await recentFiles(m.cwd, 30) };
  });
  // keeping 기획 · 시안을 앱 안에서(토큰은 데몬만 든다).
  // 설정이 없으면 503 + reason=unconfigured(앱은 「설정 없음」 안내), 항목이 없으면 404. 둘을 같은 404 로 주면 앱이 구별 못 한다(이슈 coxpit-app#1)
  const keepingFail = (reply: { code: (n: number) => { send: (b: unknown) => unknown } }, e: unknown) => {
    const message = (e as Error).message;
    const off = message.includes('설정 없음') || message.includes('토큰 없음');
    return reply.code(off ? 503 : 404).send(off ? { error: message, reason: 'unconfigured' } : { error: message });
  };
  app.get('/api/keeping/search', async (req, reply) => {
    const q = (req.query ?? {}) as { project?: string; kind?: string; q?: string; limit?: string };
    try { return { items: await keepingSearch({ project: q.project, kind: q.kind === 'plan' || q.kind === 'mockup' ? q.kind : undefined, query: q.q, limit: q.limit ? Number(q.limit) : undefined }) }; }
    catch (e) { return keepingFail(reply, e); }
  });
  app.get('/api/keeping/projects', async (_req, reply) => {
    try { return { projects: await keepingProjects() }; }
    catch (e) { return keepingFail(reply, e); }
  });
  app.get('/api/keeping/items', async (req, reply) => {
    const ids = String((req.query as { ids?: string } | undefined)?.ids ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    try { return { items: await keepingItems(ids) }; }
    catch (e) { return keepingFail(reply, e); }
  });
  app.get('/api/keeping/:id', async (req, reply) => {
    const v = Number((req.query as { version?: string } | undefined)?.version);
    try { return await keepingItem((req.params as { id: string }).id, Number.isFinite(v) && v > 0 ? v : undefined); }
    catch (e) { return keepingFail(reply, e); }
  });
  // 폰 푸시: 앱이 기기 토큰을 맡긴다 · 상태 · 시험 한 번
  app.post('/api/push/register', async (req, reply) => {
    try { registerDevice((req.body ?? {}) as Record<string, string>); return { ok: true, ...pushStatus() }; }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.get('/api/push/status', async () => pushStatus());
  app.get('/api/push/settings', async () => ({ ...pushSettings(), devices: listDevices() }));
  app.patch('/api/push/settings', async (req) => ({ ...savePushSettings((req.body ?? {}) as Record<string, never>), devices: listDevices() }));
  app.get('/api/push/devices', async () => ({ devices: listDevices() }));
  app.patch('/api/push/devices/:device', async (req, reply) => {
    const p = ((req.body ?? {}) as { policy?: string }).policy;
    if (p !== 'all' && p !== 'ask' && p !== 'off') return reply.code(400).send({ error: 'policy: all | ask | off' });
    return setDevicePolicy((req.params as { device: string }).device, p as Policy) ? { ok: true, devices: listDevices() } : reply.code(404).send({ error: 'no such device' });
  });
  app.get('/api/push/log', async (req) => ({ log: pushLog(Math.min(500, Number((req.query as { limit?: string }).limit) || 200)) }));
  startPushTicker();
  // 구독 한도 80 · 95%: 창마다 한 번 알린다(한도에 막혀 밤 작업이 서는 것)
  const usageNotified = new Map<string, number>();
  setInterval(() => {
    const u = usage();
    for (const [name, w] of [['5시간', u.fiveHour], ['주간', u.sevenDay]] as const) {
      if (!w || !w.resetsAt) continue;
      for (const th of [95, 80]) {
        if (w.used < th) continue;
        const key = `${name}|${th}`;
        if (usageNotified.get(key) !== w.resetsAt) {
          usageNotified.set(key, w.resetsAt);
          const when = new Date(w.resetsAt); const hh = `${when.getHours()}:${String(when.getMinutes()).padStart(2, '0')}`;
          void pushNotify({ chatId: 'usage', kind: 'usage', title: `${u.account ? u.account.split('@')[0] + ' · ' : ''}${name} 한도 ${w.used}%`, body: `${hh} 에 풀려요. 넘으면 밤 작업이 서요` });
        }
        break;
      }
    }
  }, 5 * 60 * 1000);
  app.get('/api/usage', async () => usage());
  // ── 클로드 계정: 기기(맥) 단위(시안 v7) ──
  app.get('/api/accounts', async () => listAccounts());
  app.post('/api/accounts/switch', async (req, reply) => {
    const r = switchTo(String((req.body as { email?: string })?.email ?? ''));
    if (!r.ok) return reply.code(400).send({ error: r.error, current: r.current });
    const liveChats = listChats().filter((c) => c.state && c.state !== 'gone').length;
    return { ok: true, current: r.current, liveChats };
  });
  app.patch('/api/accounts/default', async (_req, reply) => reply.code(410).send({ error: '기본 계정은 없어요. 맥의 계정을 바꾸세요(/api/accounts/switch)' }));
  app.patch('/api/accounts/:email', async (req, reply) => setAlias((req.params as { email: string }).email, String((req.body as { alias?: string })?.alias ?? '')) ? listAccounts() : reply.code(404).send({ error: '그런 계정이 없어요' }));
  app.delete('/api/accounts/:email', async (req, reply) => { const r = deleteAccount((req.params as { email: string }).email); return r.ok ? listAccounts() : reply.code(400).send({ error: r.error }); });
  app.post('/api/accounts/login', async (_req, reply) => { try { return await loginStart(); } catch (e) { return reply.code(500).send({ error: (e as Error).message }); } });
  app.post('/api/accounts/login/code', async (req, reply) => { try { return await loginCode(String((req.body as { code?: string })?.code ?? '')); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } });
  app.post('/api/accounts/login/cancel', async () => { loginCancel(); return { ok: true }; });
  // 대화별 계정 바꾸기는 걷어 냈다(11/03, 계정은 기기 단위). 옛 앱(빌드 31)이 부르면 이유를 돌려준다
  app.post('/api/chats/:id/account', async (_req, reply) => reply.code(410).send({ error: '계정은 대화별이 아니라 기기 단위로 바뀌어요(다음 앱 판)' }));
  // 예약 보내기(데몬이 그 때 보낸다)
  app.post('/api/chats/:id/schedule', async (req, reply) => {
    const b = (req.body ?? {}) as { text?: string; at?: number };
    try { return { chat: addSchedule((req.params as { id: string }).id, String(b.text ?? ''), Number(b.at)) }; }
    catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.delete('/api/chats/:id/schedule/:sid', async (req, reply) => {
    const p = req.params as { id: string; sid: string };
    try { return { chat: removeSchedule(p.id, p.sid) }; } catch (e) { return reply.code(404).send({ error: (e as Error).message }); }
  });
  // 앱에서 데몬 업데이트: 판 보기(?check=1 이면 원격도 지금 본다) · 당겨서 다시 켜기
  app.get('/api/version', async (req) => versionInfo((req.query as { check?: string }).check === '1'));
  app.post('/api/self-update', async () => selfUpdate());
  app.get('/api/claude-recent', async () => ({ items: recentClaude() }));
  app.get('/api/search', async (req) => ({ results: searchChats(String((req.query as { q?: string }).q ?? '').slice(0, 200)) }));
  app.post('/api/push/test', async () => ({ sent: await pushNotify({ chatId: 'test', kind: 'test', title: 'Coxpit 알림 시험', body: '이 알림이 보이면 푸시가 붙었어요.' }) }));
  app.post('/api/chats/:id/answer', async (req, reply) => {
    const b = (req.body ?? {}) as { ask?: string; allow?: boolean; note?: string; pick?: number; text?: string; answers?: ChoiceAnswer[]; move?: 'next' | 'prev' | 'close' };
    // 객관식 · 번호 메뉴: 고른 것으로 답한다
    if (b.pick !== undefined || Array.isArray(b.answers) || b.move) {
      const r = await answerTmux((req.params as { id: string }).id, String(b.ask ?? ''), b);
      return r.ok ? r : reply.code(409).send({ error: r.error ?? 'failed' });
    }
    const ok = await answerAny((req.params as { id: string }).id, String(b.ask ?? ''), b.allow === true, b.note);
    return ok ? { ok } : reply.code(409).send({ error: 'no such question' });
  });
  // 비상구: 화면이 모르는 질문일 때 앱 키패드가 키를 누른다
  app.post('/api/chats/:id/keys', async (req, reply) => {
    const b = (req.body ?? {}) as { keys?: unknown; text?: unknown };
    const keys = Array.isArray(b.keys) ? b.keys.map(String).slice(0, 30) : [];
    const text = typeof b.text === 'string' ? b.text.slice(0, 2000) : undefined;
    if (!keys.length && !text) return reply.code(400).send({ error: 'no keys' });
    return (await padKeys((req.params as { id: string }).id, keys, text)) ? { ok: true } : reply.code(400).send({ error: 'bad key or no terminal' });
  });
  app.post('/api/chats/:id/interrupt', async (req) => ({ ok: await interruptAny((req.params as { id: string }).id) }));
  app.post('/api/chats/:id/close', async (req) => { closeChat((req.params as { id: string }).id); return { ok: true }; });
  app.post('/api/chats/:id/restore', async (req, reply) => {
    const m = restoreChat((req.params as { id: string }).id);
    return m ? { ok: true, chat: m } : reply.code(410).send({ error: '되돌릴 수 있는 때(30초)가 지났어요' });
  });
  app.delete('/api/chats/:id', async (req, reply) =>
    (await deleteChat((req.params as { id: string }).id)) ? { ok: true } : reply.code(404).send({ error: 'not found' }));
  // 넘겨 받을 수 있는 coxpit 세션 — claude 세션 id 가 붙은 열린 run
  app.get('/api/chats-candidates', async () => {
    const rows = await db.select().from(agentRuns);
    const ts = await db.select().from(tasks);
    const taskTitle = new Map(ts.map((t) => [t.id, t.title]));
    const adopted = new Set(listChats().map((c) => c.runId).filter((x) => x != null));
    return { runs: rows.filter((r) => r.tmuxWindow && r.worktreePath && r.status !== 'closed' && !adopted.has(r.id))
      .map((r) => ({ runId: r.id, title: r.title || taskTitle.get(r.taskId) || '', cwd: r.worktreePath, sid: r.claudeSessionId, live: !!r.tmuxWindow })) };
  });
  app.get('/ws/chat/:id', { websocket: true }, (socket, req) => {
    startTmuxWatch();
    const id = (req.params as { id: string }).id;
    const d = chatDetail(id);
    if (!d) { socket.send(JSON.stringify({ t: 'error', message: 'not found' })); socket.close(); return; }
    // 증분 hello: 앱이 이미 가진 턴 수(have)와 그 마지막 턴 글의 지문(tail)이 맞으면 그 뒤만 보낸다(300턴 300KB → 몇 KB)
    const q = (req.query ?? {}) as { have?: string; tail?: string };
    const have = Math.max(0, Number(q.have) || 0);
    const tailOk = have > 0 && have <= d.turns.length && q.tail && createHash('sha1').update(d.turns[have - 1]!.text).digest('hex').slice(0, 16) === q.tail;
    // 앱의 마지막 턴이 내 말이면 그 앞 답이 미완성으로 남아 있을 수 있다 → 마지막 답부터 다시
    const from = tailOk ? backToAnswer(d.turns, have) : 0;
    // 증분은 앱 사본이 이미 틀렸으면 못 고친다(빈 답이 그대로 남았다, 11/18) → 열 때는 늘 통째로. 증분은 끔
    void from;
    if (false as boolean) socket.send(wfJson({ t: 'hello', ...d, turns: d.turns.slice(from), from, total: d.turns.length }));
    else socket.send(wfJson({ t: 'hello', ...d }));
    const off = subscribe(id, (e) => { try { socket.send(wfJson(e)); } catch { /* 끊김 */ } });
    const ping = setInterval(() => { try { socket.ping(); } catch { /* 끊김 */ } }, 25000);
    socket.on('close', () => { off(); clearInterval(ping); });
  });

  // xterm 배포본 서빙(브라우저 터미널용, CDN 없음)
  app.get('/vendor/:file', async (req, reply) => {
    const { file } = req.params as { file: string };
    const v = VENDOR[file];
    if (!v) return reply.code(404).send({ error: 'not found' });
    const path = require_.resolve(v.pkg).replace(/package\.json$/, v.rel);
    const body = await readFile(path);
    return reply.type(v.type).header('cache-control', 'public, max-age=86400').send(body);
  });

  // 브랜드 에셋 서빙(로고 마크·마스코트 컷·워드마크 폰트·favicon). CDN 없음, 패키지 동봉.
  const BRAND_FILES = new Set([
    'mark.png', 'sleep.png', 'wave.png', 'pixelify.woff2',
    'favicon.ico', 'favicon-16.png', 'favicon-32.png',
    'apple-touch-icon.png', 'icon-192.png', 'icon-512.png',
  ]);
  async function sendBrand(file: string, reply: import('fastify').FastifyReply) {
    if (!BRAND_FILES.has(file)) return reply.code(404).send({ error: 'not found' });
    const body = await readFile(new URL('./brand/' + file, import.meta.url));
    return reply.type(contentTypeFor(file)).header('cache-control', 'public, max-age=86400').send(body);
  }
  app.get('/brand/:file', async (req, reply) =>
    sendBrand((req.params as { file: string }).file, reply));
  app.get('/favicon.ico', async (_req, reply) => sendBrand('favicon.ico', reply));

  // run 터미널 — tmux 세션에 PTY attach, WS 로 중계.
  // client → {t:'i',d:string} 입력 · {t:'r',cols,rows} 리사이즈 / server → {t:'o',d} 출력 · {t:'exit'}
  // 하드닝: ?cols&rows 초기 크기(80x24 경유 제거) · 세션 자동 소생 · keepalive · 백프레셔.
  app.get('/ws/term/:id', { websocket: true }, async (socket, req) => {
    const id = Number((req.params as { id: string }).id);
    const q = (req.query ?? {}) as { cols?: string; rows?: string };
    const cols = Math.max(20, Math.min(500, Number(q.cols) || 80));
    const rows = Math.max(5, Math.min(200, Number(q.rows) || 24));
    const info = await getRunTermInfo(id);
    if (!info) {
      // tmuxWindow 가 없음 = 세션이 정리됐거나(닫힌 task·cleanup) run 미존재.
      // 죽은 세션에 attach 를 시도하지 말고 명확한 사유로 닫는다.
      const rr = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
      const d = rr[0]
        ? 'terminal unavailable — worktree cleaned (run closed or cleaned up)'
        : 'run not found';
      socket.send(JSON.stringify({ t: 'err', d }));
      socket.close();
      return;
    }
    // 세션 자동 소생 — 셸 exit · 재부팅으로 죽었어도 worktree 가 살아있으면 그 자리에서 재생성
    const ens = await ensureRunTmux(id);
    if (ens === 'failed') {
      socket.send(JSON.stringify({ t: 'err', d: `tmux session '${info.session}' gone and could not be revived (worktree missing?)` }));
      socket.close();
      return;
    }
    if (ens === 'revived') socket.send(JSON.stringify({ t: 'o', d: '\r\n\x1b[90m[coxpit] session revived in the worktree\x1b[0m\r\n' }));
    let term;
    try {
      term = openTerm(info.machine, info.session, cols, rows);
    } catch (e) {
      // 에러 문구를 실행 가능한 사유로 번역(원문은 원인을 가린다 — issue #9/#10).
      const raw = String(e);
      let d: string;
      if (raw.includes('posix_spawnp failed')) {
        d = 'no free pty on this machine (kern.tty.ptmx_max reached) — restart the coxpit daemon';
        req.log.warn({ err: raw }, 'pty exhausted (posix_spawnp failed) — machine out of ptys');
      } else if (raw.includes('ENOENT')) {
        const bin = /spawn (\S+) ENOENT/.exec(raw)?.[1] ?? 'tmux';
        d = `terminal binary "${bin}" not found on the daemon PATH — install it, or set COXPIT_TMUX / launch the app with Homebrew on PATH`;
        req.log.warn({ err: raw }, 'terminal binary not on PATH (ENOENT)');
      } else {
        d = 'pty spawn failed: ' + raw.slice(0, 200);
      }
      socket.send(JSON.stringify({ t: 'err', d }));
      socket.close();
      return;
    }
    liveTerminals++;   // pty 압력 지표(/api/health) — close 에서 정확히 1회 감소
    agentAttach(id);   // 에이전트 상태 추적 시작(refcount — 같은 run 에 여러 클라이언트가 붙어도 tracker 는 하나)
    let closed = false;
    // 백프레셔 — WS 송신 버퍼가 차면 pty 를 잠시 멈춰 폭주 방지
    let paused = false;
    term.onData((d) => {
      agentFeed(id, d);
      try {
        socket.send(JSON.stringify({ t: 'o', d }));
        if (!paused && socket.bufferedAmount > 800_000) { paused = true; try { term.pause(); } catch { /* n/a */ } }
      } catch { /* closed */ }
    });
    const drain = setInterval(() => {
      if (paused && socket.bufferedAmount < 100_000) { paused = false; try { term.resume(); } catch { /* n/a */ } }
    }, 200);
    const keepalive = setInterval(() => { try { socket.ping(); } catch { /* closed */ } }, 30_000);

    term.onExit(() => { agentExit(id); try { socket.send(JSON.stringify({ t: 'exit' })); socket.close(); } catch { /* closed */ } });
    socket.on('message', (raw: Buffer) => {
      try {
        const m = JSON.parse(raw.toString()) as { t?: string; d?: string; cols?: number; rows?: number };
        if (m.t === 'i' && typeof m.d === 'string') { agentInput(id); term.write(m.d); }
        else if (m.t === 'r' && m.cols && m.rows) term.resize(Math.max(20, Math.min(500, m.cols)), Math.max(5, Math.min(200, m.rows)));
      } catch { /* ignore */ }
    });
    socket.on('close', () => {
      if (!closed) { closed = true; liveTerminals = Math.max(0, liveTerminals - 1); agentDetach(id); }
      clearInterval(drain); clearInterval(keepalive);
      try { term.kill(); } catch { /* gone */ }
    });
  });

  return app;
}
