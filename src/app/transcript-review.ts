import './transcript-review.css';
import { changeTurn, findText, replaceFindings, reviewText, scanTurn, type Finding, type Turn } from './review.ts';

interface ReviewOptions {
  turns: Turn[];
  audio?: HTMLAudioElement;
  formatTime(seconds: number): string;
  apply(turns: Turn[]): void;
  download(text: string): void;
}

export function openReview(options: ReviewOptions) {
  const dialog = document.createElement('dialog');
  dialog.className = 'transcript-review';
  dialog.setAttribute('aria-label', 'Review transcript');
  dialog.innerHTML = `
    <header><h2>Review transcript</h2><button data-action="close" aria-label="Close review">✕</button></header>
    <nav aria-label="Review tools">
      <button data-mode="review">Review</button>
      <button data-mode="search">Find &amp; replace</button>
      <button data-mode="privacy">Privacy</button>
    </nav>
    <div class="review-tools">
      <div data-pane="review">
        <select aria-label="Filter passages" class="select" id="review-filter">
          <option value="all">All passages</option><option value="queue">Needs review</option>
          <option value="flag">Flagged</option><option value="done">Reviewed</option>
        </select><span id="review-stats"></span>
      </div>
      <div data-pane="search" hidden>
        <input type="search" class="select" id="review-find" placeholder="Find text" aria-label="Find text">
        <input class="select" id="review-replace" placeholder="Replace with" aria-label="Replace with">
        <label><input type="checkbox" id="review-case"> Match case</label>
        <button data-action="replace">Replace</button><button data-action="all">Replace all</button>
      </div>
      <div data-pane="privacy" hidden>
        <label><input id="review-manual" type="checkbox"> All passages</label>
        <p>Check emails and long numbers. Select other details to mask them. TXT uses anonymous speaker labels. Check for missed names before sharing. Audio stays unchanged.</p>
      </div>
    </div>
    <div class="review-body">
      <aside><div id="review-count" role="status"></div><div id="review-list"></div></aside>
      <section>
        <div class="review-row">
          <button data-action="play">▶ Replay (Alt+R)</button><span id="review-time"></span>
          <button data-action="prev" aria-label="Previous passage">↑</button>
          <button data-action="next" aria-label="Next passage">↓</button>
          <button data-action="flag">⚑ Flag</button>
        </div>
        <div class="review-row" id="review-assign">
          <label for="review-speaker">Speaker</label>
          <select id="review-speaker" class="select" title="Use number keys 1 to 9 on a passage in the list"></select>
          <button data-action="new">Assign name</button>
          <input class="select" id="review-name" maxlength="40" aria-label="New speaker name" placeholder="Speaker name" hidden>
          <button data-action="save" hidden>Assign</button>
          <small id="review-shortcuts">Focus a passage and press 1–9</small>
        </div>
        <textarea id="review-edit" spellcheck="true" aria-label="Edit passage"></textarea>
        <div class="review-row" id="review-suggestion"></div>
        <div class="review-row">
          <button data-action="undo">Undo</button>
          <button data-action="mask" hidden>Mask selection</button>
          <button data-action="skip" hidden>Skip</button>
          <button data-action="done">Mark reviewed</button>
        </div>
      </section>
    </div>
    <footer><span id="review-message" role="status"></span><button data-action="cancel">Cancel</button>
      <button data-action="download" class="btn-secondary" hidden>Download private TXT</button>
      <button data-action="apply" class="btn-primary">Apply changes</button></footer>`;
  document.body.append(dialog);
  const get = <T extends HTMLElement = HTMLElement>(id: string) => dialog.querySelector<T>('#review-' + id)!;
  const action = (name: string) => dialog.querySelector<HTMLButtonElement>('[data-action="' + name + '"]')!;
  const editor = get<HTMLTextAreaElement>('edit');
  const filter = get<HTMLSelectElement>('filter');
  const find = get<HTMLInputElement>('find');
  const replace = get<HTMLInputElement>('replace');
  const exact = get<HTMLInputElement>('case');
  const speaker = get<HTMLSelectElement>('speaker');
  const list = get('list');
  const manual = get<HTMLInputElement>('manual');
  const name = get<HTMLInputElement>('name');
  let turns = options.turns.slice();
  let mode = 'review';
  let current = 0;
  let cursor = 0;
  let matches: Finding[] = [];
  let skipped = new Set<string>();
  let serial = 0;
  let typing = false;
  const history: { turns: Turn[]; current: number; skipped: Set<string> }[] = [];
  const roster = new Set(turns.flatMap(turn => turn.speaker ? [turn.speaker] : []));
  const mark = (match: Finding) => JSON.stringify([match.index, match.offset, match.value]);
  const audio = options.audio;
  const stop = () => audio?.pause();
  const onTime = () => {
    if (audio && audio.currentTime >= turns[current].end + 0.3) stop();
  };
  audio?.addEventListener('timeupdate', onTime);
  dialog.onclose = () => {
    stop();
    audio?.removeEventListener('timeupdate', onTime);
    dialog.remove();
  };

  function remember() {
    history.push({ turns, current, skipped });
    if (history.length > 60) history.shift();
    typing = false;
    action('undo').disabled = false;
    get('message').textContent = '';
  }

  function update(turn: Turn) {
    turns = turns.slice();
    turns[current] = turn;
  }

  function issues(i: number) {
    return scanTurn(turns[i].text, i).filter(issue => !skipped.has(mark(issue)));
  }

  function refreshList() {
    const pending = (i: number) => turns[i].decision === 'flag' || (turns[i].decision !== 'done' &&
      (issues(i).length > 0 || turns[i].speaker === 'Unassigned' || /\[(inaudible|unclear|unintelligible|unknown)\]|\?{2,}/i.test(turns[i].text)));
    const queue = turns.map((_, i) => pending(i));
    get('stats').textContent = queue.filter(Boolean).length + ' to check · ' + turns.filter(t => t.decision === 'done').length + ' reviewed';
    matches = mode === 'search' ? findText(turns, find.value, exact.checked)
      : mode === 'privacy' && !manual.checked ? turns.flatMap((t, i) => scanTurn(t.text, i, true)).filter(m => !skipped.has(mark(m)))
      : turns.flatMap((t, i) => (mode === 'privacy' || filter.value === 'all' || filter.value === t.decision || (filter.value === 'queue' && queue[i]))
        ? [{ index: i, offset: 0, value: '', label: t.decision === 'flag' ? '⚑' : t.decision === 'done' ? '✓' : queue[i] ? 'Check' : '' }] : []);
    get('count').textContent = (mode === 'review' || mode === 'privacy' && manual.checked) ? matches.length + (matches.length === 1 ? ' passage' : ' passages')
      : mode === 'privacy' ? matches.length + ' possible identifiers' : matches.length + ' matches';
    list.replaceChildren();
    matches.forEach((m, i) => {
      const button = document.createElement('button');
      const t = turns[m.index];
      const info = document.createElement('small');
      info.textContent = [options.formatTime(t.start), t.speaker, m.label].filter(Boolean).join(' · ');
      const preview = document.createElement('span');
      preview.textContent = t.text.slice(Math.max(0, m.offset - 16), m.offset + 90) || 'Empty passage';
      button.append(info, preview);
      button.onclick = () => select(i);
      button.onkeydown = event => {
        if (mode === 'privacy') return;
        const name = [...roster][Number(event.key) - 1];
        if (name && !event.ctrlKey && !event.altKey && !event.metaKey) {
          event.preventDefault();
          select(i);
          assign(name);
          (list.children[cursor] as HTMLElement)?.focus();
        }
      };
      list.append(button);
    });
    action('all').disabled = !matches.length;
    action('all').textContent = 'Replace all (' + matches.length + ')';
  }

  function select(index: number, keep = false) {
    stop();
    typing = false;
    cursor = matches.length ? Math.max(0, Math.min(index, matches.length - 1)) : -1;
    const item = matches[cursor];
    if (item && !keep) current = item.index;
    const turn = turns[current];
    const hit = item?.index === current && item.value ? item : null;
    const privacy = mode === 'privacy';
    const empty = mode === 'review' && !item;
    editor.value = empty ? '' : turn.text;
    editor.placeholder = empty ? 'No passages match this filter.' : '';
    editor.disabled = empty;
    action('done').disabled = action('flag').disabled = empty;
    if (hit) {
      editor.setSelectionRange(hit.offset, hit.offset + hit.value.length);
      if (document.activeElement !== find && document.activeElement !== replace) editor.focus();
    }
    list.querySelector('[aria-current]')?.removeAttribute('aria-current');
    const row = list.children[cursor];
    if (row && item.index === current) {
      row.setAttribute('aria-current', 'true');
      row.scrollIntoView({ block: 'nearest' });
    }
    action('prev').disabled = cursor <= 0;
    action('next').disabled = cursor >= matches.length - 1;
    action('replace').disabled = !hit;
    action('play').disabled = empty || !audio || turn.end <= turn.start;
    action('undo').disabled = !history.length;
    action('flag').textContent = turn.decision === 'flag' ? '⚑ Unflag' : '⚐ Flag';
    action('done').textContent = turn.decision === 'done' ? 'Reopen' : 'Mark reviewed';
    action('done').hidden = mode !== 'review';
    action('flag').hidden = mode !== 'review';
    action('mask').hidden = !privacy;
    action('skip').hidden = !privacy || !hit;
    action('download').hidden = !privacy;
    get('time').textContent = options.formatTime(turn.start) + ' / ' + options.formatTime(turn.end);
    speaker.replaceChildren(...[...roster].map((name, i) => new Option((i + 1) + ' · ' + name, name)));
    speaker.value = turn.speaker ?? '';
    speaker.hidden = !roster.size;
    get('shortcuts').hidden = roster.size < 2;
    name.hidden = action('save').hidden = true;
    get('time').hidden = empty || turn.end <= turn.start;
    action('play').hidden = !audio;
    get('assign').hidden = privacy || empty;
    const suggestions = get('suggestion');
    suggestions.replaceChildren();
    if (!empty && mode === 'review' && turn.decision !== 'done') {
      for (const issue of issues(current)) {
        const button = document.createElement('button');
        button.textContent = issue.value + ' → ' + issue.suggestion;
        button.onclick = () => replaceItems([issue], issue.suggestion!);
        suggestions.append(button);
      }
    }
  }

  function render(index = 0, keep = false) {
    refreshList();
    select(index, keep);
  }

  function switchMode(next: string) {
    mode = next;
    dialog.querySelectorAll<HTMLElement>('[data-pane]').forEach(el => el.hidden = el.dataset.pane !== mode);
    dialog.querySelectorAll<HTMLElement>('[data-mode]').forEach(el => el.setAttribute('aria-pressed', String(el.dataset.mode === mode)));
    refreshList();
    select(mode === 'review' ? matches.findIndex(m => m.index === current) : 0);
    if (mode === 'search') find.focus();
  }

  function assign(name: string) {
    if (!name || name === turns[current].speaker) return;
    remember();
    roster.add(name);
    // Speaker-labelled exports need a label on every turn.
    if (turns.some(t => !t.speaker)) {
      roster.add('Unassigned');
      turns = turns.map(t => t.speaker ? t : changeTurn(t, t.text, 'Unassigned'));
    }
    update(changeTurn(turns[current], turns[current].text, name));
    render(cursor, true);
  }

  function replaceItems(items: Finding[], value: string) {
    if (!items.length || !items[0]) return;
    remember();
    turns = replaceFindings(turns, items, value);
    render(cursor);
  }

  editor.oninput = () => {
    if (!typing) remember();
    typing = true;
    update(changeTurn(turns[current], editor.value));
    get('suggestion').replaceChildren();
    action('done').textContent = 'Mark reviewed';
    action('replace').disabled = true;
    action('all').disabled = true;
    action('skip').hidden = true;
    const start = editor.selectionStart;
    refreshList();
    cursor = matches.findIndex(m => m.index === current && m.offset >= start);
    if (cursor < 0) cursor = matches.findIndex(m => m.index === current);
    list.children[cursor]?.setAttribute('aria-current', 'true');
    action('prev').disabled = cursor <= 0;
    action('next').disabled = cursor >= matches.length - 1;
  };
  editor.onblur = () => { typing = false; };
  speaker.onchange = () => assign(speaker.value);
  filter.onchange = find.oninput = exact.onchange = () => render();
  dialog.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach(btn => btn.onclick = () => switchMode(btn.dataset.mode!));
  manual.onchange = () => render();
  action('new').onclick = () => {
    name.hidden = action('save').hidden = false;
    name.value = '';
    name.focus();
  };
  action('save').onclick = () => assign(name.value.replace(/[:\r\n]/g, '').trim());
  name.onkeydown = event => {
    if (event.key === 'Enter') action('save').click();
  };
  action('play').onclick = () => {
    if (!audio) return;
    audio.currentTime = Math.max(0, turns[current].start - 2);
    void audio.play().catch(() => get('message').textContent = 'Audio unavailable');
  };
  dialog.onkeydown = event => {
    if (!event.altKey || event.ctrlKey || event.metaKey || !audio) return;
    if (event.key.toLowerCase() === 'r') {
      event.preventDefault();
      action('play').click();
    }
  };
  action('prev').onclick = () => select(cursor - 1);
  action('next').onclick = () => select(cursor + 1);
  for (const key of ['done', 'flag'] as const) {
    action(key).onclick = () => {
      remember();
      const t = turns[current];
      update({ ...t, decision: t.decision === key ? undefined : key });
      render(cursor + (key === 'done' && filter.value === 'all' ? 1 : 0));
    };
  }
  action('replace').onclick = () => replaceItems([matches[cursor]], replace.value);
  action('all').onclick = () => replaceItems(matches, replace.value);
  action('skip').onclick = () => {
    remember();
    skipped = new Set(skipped).add(mark(matches[cursor]));
    render(cursor);
  };
  action('mask').onclick = () => {
    const offset = editor.selectionStart;
    const value = editor.value.slice(offset, editor.selectionEnd);
    if (!value) { get('message').textContent = 'Select text to mask.'; return; }
    const label = matches[cursor]?.value === value ? matches[cursor].label : 'PRIVATE';
    let token: string;
    do token = '[' + label + '_' + String(++serial).padStart(3, '0') + ']';
    while (turns.some(t => t.text.includes(token)));
    replaceItems([{ index: current, offset, value, label }], token);
  };
  action('undo').onclick = () => {
    const previous = history.pop();
    if (!previous) return;
    ({ turns, current, skipped } = previous);
    refreshList();
    select(matches.findIndex(m => m.index === current), true);
  };
  action('download').onclick = () => options.download(reviewText(turns, true));
  action('apply').onclick = () => {
    if (!turns.some(t => t.text.trim())) { get('message').textContent = 'Keep at least one passage.'; return; }
    options.apply(turns);
    dialog.close();
  };
  action('close').onclick = action('cancel').onclick = () => dialog.close();
  dialog.showModal();
  switchMode(mode);
}
