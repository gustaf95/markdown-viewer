import type { EditorView } from '@milkdown/kit/prose/view';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';

/**
 * 찾기(Ctrl+F) / 바꾸기(Ctrl+R) 막대
 *  - 보기 모드: 렌더링된 본문(#content)의 텍스트를 검색한다. 바꾸기는 할 수 없다.
 *  - 편집 모드: ProseMirror 문서를 검색하고, 바꾸기는 트랜잭션으로 적용한다
 *    (그래서 Ctrl+Z로 되돌릴 수 있고 '모두 바꾸기'는 한 번에 되돌려진다).
 *  - 하이라이트는 CSS Custom Highlight API로 그린다 — DOM을 건드리지 않으므로
 *    보기용 DOM(내보내기 원본)이나 편집기 DOM을 오염시키지 않는다.
 */
export interface FindHost {
  mode(): 'none' | 'view' | 'edit';
  content: HTMLElement;
  viewport: HTMLElement;
  editorView(): EditorView | null;
  /** 바꾸기를 위해 편집 모드로 전환 (실패하면 false) */
  enterEditMode(): Promise<boolean>;
  toast(message: string): void;
}

export interface FindBar {
  open(withReplace: boolean): Promise<void>;
  close(): void;
  /** 문서가 다시 그려졌거나 모드가 바뀌었을 때 검색 결과를 다시 계산 */
  refresh(): void;
}

/** 보기 모드 일치 항목: DOM Range / 편집 모드: 문서 위치 */
interface Match {
  range: Range | null;
  from: number;
  to: number;
}

const HL_ALL = 'mdv-find';
const HL_CURRENT = 'mdv-find-current';
/** 이 안의 텍스트는 검색하지 않는다 (복사 버튼, KaTeX 내부 표현 등) */
const SKIP_SELECTOR = '.copy-btn, .katex, script, style';
/** 블록 경계 — 서로 다른 블록의 텍스트가 이어 붙어 일치하지 않도록 구분자를 넣는다 */
const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote, dt, dd, figcaption, div';
/** 문단 속 이미지/수식 같은 비텍스트 노드 자리 — 검색어에 들어올 수 없는 문자 */
const OBJECT_CHAR = '￼';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

export function createFindBar(host: FindHost): FindBar {
  const bar = $('find-bar');
  const findInput = $<HTMLInputElement>('find-input');
  const replaceInput = $<HTMLInputElement>('replace-input');
  const replaceRow = $('replace-row');
  const countLabel = $('find-count');
  const caseButton = $('find-case');

  let matches: Match[] = [];
  let current = -1;
  let caseSensitive = false;

  const highlightsSupported = typeof CSS !== 'undefined' && 'highlights' in CSS;

  function buildRegex(): RegExp | null {
    const q = findInput.value;
    if (!q) return null;
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, caseSensitive ? 'g' : 'gi');
  }

  // -------------------------------------------------------------------------
  // 검색
  // -------------------------------------------------------------------------
  function searchView(re: RegExp): Match[] {
    // 본문 텍스트 노드를 하나의 문자열로 잇고, 각 노드가 시작하는 위치를 기억한다
    const segments: { node: Text; start: number }[] = [];
    let text = '';
    let lastBlock: Element | null = null;
    const walker = document.createTreeWalker(host.content, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.parentElement?.closest(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const node = n as Text;
      const block = node.parentElement?.closest(BLOCK_SELECTOR) ?? null;
      if (block !== lastBlock) {
        text += '\n';
        lastBlock = block;
      }
      segments.push({ node, start: text.length });
      text += node.data;
    }

    // 전역 위치 -> 텍스트 노드 (마지막으로 start <= idx 인 조각)
    const locate = (idx: number): { node: Text; offset: number } => {
      let lo = 0;
      let hi = segments.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segments[mid].start <= idx) lo = mid;
        else hi = mid - 1;
      }
      const seg = segments[lo];
      return { node: seg.node, offset: idx - seg.start };
    };

    const result: Match[] = [];
    for (const m of text.matchAll(re)) {
      const startIdx = m.index ?? 0;
      const endIdx = startIdx + m[0].length;
      const s = locate(startIdx);
      const e = locate(endIdx - 1); // 마지막 글자가 속한 노드 기준으로 끝을 잡는다
      const range = document.createRange();
      range.setStart(s.node, s.offset);
      range.setEnd(e.node, e.offset + 1);
      result.push({ range, from: startIdx, to: endIdx });
    }
    return result;
  }

  function searchEditor(view: EditorView, re: RegExp): Match[] {
    const result: Match[] = [];
    view.state.doc.descendants((node: PmNode, pos: number) => {
      if (!node.isTextblock) return true;
      // 문단 안의 글자마다 문서 위치를 기록 (서식이 바뀌는 지점을 넘어서도 일치하도록)
      let text = '';
      const posOf: number[] = [];
      node.forEach((child, offset) => {
        const p = pos + 1 + offset;
        if (child.isText && child.text) {
          for (let i = 0; i < child.text.length; i++) posOf.push(p + i);
          text += child.text;
        } else {
          posOf.push(p);
          text += OBJECT_CHAR;
        }
      });
      for (const m of text.matchAll(re)) {
        const startIdx = m.index ?? 0;
        const endIdx = startIdx + m[0].length;
        result.push({ range: null, from: posOf[startIdx], to: posOf[endIdx - 1] + 1 });
      }
      return false;
    });

    // 하이라이트용 DOM Range — 텍스트 노드로 대응되지 않는 곳(코드 블록 편집기 등)은 건너뛴다
    for (const match of result) {
      try {
        const s = view.domAtPos(match.from, 1);
        const e = view.domAtPos(match.to, -1);
        if (s.node.nodeType === Node.TEXT_NODE && e.node.nodeType === Node.TEXT_NODE) {
          const range = document.createRange();
          range.setStart(s.node, s.offset);
          range.setEnd(e.node, e.offset);
          match.range = range;
        }
      } catch {
        /* 하이라이트만 생략 */
      }
    }
    return result;
  }

  /** 검색을 다시 실행. anchor가 있으면 그 위치 이후의 첫 일치 항목을 현재로 삼는다 */
  function runSearch(anchor?: number): void {
    const re = buildRegex();
    const mode = host.mode();
    const view = host.editorView();
    if (!re || mode === 'none') matches = [];
    else if (mode === 'edit' && view) matches = searchEditor(view, re);
    else if (mode === 'view') matches = searchView(re);
    else matches = [];

    if (matches.length === 0) current = -1;
    else if (anchor !== undefined) {
      const idx = matches.findIndex((m) => m.from >= anchor);
      current = idx === -1 ? 0 : idx;
    } else {
      current = Math.min(Math.max(current, 0), matches.length - 1);
    }
    paint();
  }

  // -------------------------------------------------------------------------
  // 표시
  // -------------------------------------------------------------------------
  function clearHighlights(): void {
    if (!highlightsSupported) return;
    CSS.highlights.delete(HL_ALL);
    CSS.highlights.delete(HL_CURRENT);
  }

  function paint(): void {
    clearHighlights();
    if (highlightsSupported && matches.length > 0) {
      const all = matches.filter((m, i) => m.range && i !== current).map((m) => m.range as Range);
      CSS.highlights.set(HL_ALL, new Highlight(...all));
      const cur = matches[current]?.range;
      if (cur) CSS.highlights.set(HL_CURRENT, new Highlight(cur));
    }
    if (!findInput.value) countLabel.textContent = '';
    else if (matches.length === 0) countLabel.textContent = '결과 없음';
    else countLabel.textContent = `${current + 1}/${matches.length}`;
    countLabel.classList.toggle('none', !!findInput.value && matches.length === 0);
  }

  /** 현재 일치 항목이 화면 밖이면 가운데로 스크롤 */
  function revealCurrent(): void {
    const m = matches[current];
    if (!m) return;
    let rect: DOMRect | null = m.range ? m.range.getBoundingClientRect() : null;
    if ((!rect || (rect.width === 0 && rect.height === 0)) && host.mode() === 'edit') {
      const view = host.editorView();
      try {
        const c = view?.coordsAtPos(m.from);
        if (c) rect = new DOMRect(c.left, c.top, 0, c.bottom - c.top);
      } catch { /* 스크롤 생략 */ }
    }
    if (!rect) return;
    const vp = host.viewport.getBoundingClientRect();
    const margin = 40;
    if (rect.top < vp.top + margin || rect.bottom > vp.bottom - margin) {
      host.viewport.scrollTop += rect.top - vp.top - vp.height / 2;
    }
  }

  function step(delta: 1 | -1): void {
    if (matches.length === 0) return;
    current = (current + delta + matches.length) % matches.length;
    paint();
    revealCurrent();
  }

  // -------------------------------------------------------------------------
  // 바꾸기 (편집 모드 전용)
  // -------------------------------------------------------------------------
  async function ensureEditable(): Promise<EditorView | null> {
    if (host.mode() !== 'edit') {
      if (!(await host.enterEditMode())) return null;
      runSearch();
    }
    return host.editorView();
  }

  async function replaceCurrent(): Promise<void> {
    const view = await ensureEditable();
    if (!view) return;
    const m = matches[current];
    if (!m) return;
    const text = replaceInput.value;
    view.dispatch(view.state.tr.insertText(text, m.from, m.to).scrollIntoView());
    runSearch(m.from + text.length); // 바꾼 곳 다음 항목으로
    revealCurrent();
  }

  async function replaceAll(): Promise<void> {
    const view = await ensureEditable();
    if (!view || matches.length === 0) return;
    const text = replaceInput.value;
    const count = matches.length;
    // 뒤에서부터 바꿔야 앞쪽 위치가 밀리지 않는다. 한 트랜잭션 = 한 번의 실행 취소
    const tr = view.state.tr;
    for (let i = matches.length - 1; i >= 0; i--) tr.insertText(text, matches[i].from, matches[i].to);
    view.dispatch(tr);
    runSearch();
    host.toast(`${count}개 항목을 바꿨습니다.`);
  }

  // -------------------------------------------------------------------------
  // 열기 / 닫기
  // -------------------------------------------------------------------------
  function selectedText(): string {
    const sel = window.getSelection()?.toString() ?? '';
    return sel && !sel.includes('\n') && sel.length <= 200 ? sel : '';
  }

  async function open(withReplace: boolean): Promise<void> {
    if (host.mode() === 'none') {
      host.toast('먼저 문서를 여세요.');
      return;
    }
    const seed = selectedText();
    if (withReplace && host.mode() !== 'edit') {
      if (!(await host.enterEditMode())) return;
    }
    if (seed) findInput.value = seed;
    if (withReplace) replaceRow.hidden = false; // Ctrl+F로 다시 열 때는 바꾸기 줄을 그대로 둔다
    bar.hidden = false;
    runSearch(anchorFromSelection());
    revealCurrent();
    if (withReplace && findInput.value) {
      replaceInput.focus();
      replaceInput.select();
    } else {
      findInput.focus();
      findInput.select();
    }
  }

  /** 편집 중이면 커서 위치부터 찾기 시작 */
  function anchorFromSelection(): number | undefined {
    if (host.mode() !== 'edit') return undefined;
    return host.editorView()?.state.selection.from;
  }

  function close(): void {
    if (bar.hidden) return;
    const m = matches[current];
    bar.hidden = true;
    replaceRow.hidden = true;
    clearHighlights();
    // 마지막으로 보던 항목을 선택 상태로 남겨, 닫은 뒤 바로 복사/편집할 수 있게 한다
    const view = host.editorView();
    if (host.mode() === 'edit' && view) {
      if (m) {
        try {
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, m.from, m.to)));
        } catch { /* 선택 생략 */ }
      }
      view.focus();
    } else if (m?.range) {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(m.range);
    }
    matches = [];
    current = -1;
  }

  function refresh(): void {
    if (bar.hidden) return;
    if (host.mode() !== 'edit') replaceRow.hidden = true; // 보기 모드에서는 바꿀 수 없다
    if (host.mode() === 'none') {
      close();
      return;
    }
    runSearch();
  }

  // -------------------------------------------------------------------------
  // 이벤트
  // -------------------------------------------------------------------------
  findInput.addEventListener('input', () => {
    runSearch(anchorFromSelection());
    revealCurrent();
  });
  findInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      step(ev.shiftKey ? -1 : 1);
    }
  });
  replaceInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      if (ev.ctrlKey) void replaceAll();
      else void replaceCurrent();
    }
  });
  bar.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  });
  caseButton.addEventListener('click', () => {
    caseSensitive = !caseSensitive;
    caseButton.classList.toggle('active', caseSensitive);
    caseButton.setAttribute('aria-pressed', String(caseSensitive));
    runSearch();
    findInput.focus();
  });
  $('find-prev').addEventListener('click', () => step(-1));
  $('find-next').addEventListener('click', () => step(1));
  $('find-close').addEventListener('click', () => close());
  $('replace-one').addEventListener('click', () => void replaceCurrent());
  $('replace-all').addEventListener('click', () => void replaceAll());

  return { open, close, refresh };
}
