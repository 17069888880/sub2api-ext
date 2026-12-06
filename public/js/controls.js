// Two small controls the pages share: a segmented control and a menu that opens from a button.
import { h, mount, icon } from './dom.js';

let serial = 0;

/**
 * Segmented control: a grey track with one white thumb. It is a radio group made of native radio
 * inputs, so Tab enters it once and the arrow keys move and choose, as people expect.
 * options: [{ value, text, count? }]; onChange(value) runs when the choice changes by hand.
 * Returns { el, value(), update(options, value) }. update() keeps the nodes when only counts changed,
 * so the keyboard focus survives a refresh of the numbers.
 */
export function segmented({ label, options, value, onChange }) {
  const name = `seg-${serial += 1}`;
  const el = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label });
  let current = value;
  let items = new Map(); // value -> { input, count }

  function build(opts) {
    items = new Map();
    mount(el, opts.map((o) => {
      const input = h('input', { type: 'radio', class: 'seg-input', name, value: o.value });
      const count = h('span', { class: 'seg-count mono' });
      input.addEventListener('change', () => {
        if (!input.checked) return;
        current = o.value;
        input.parentNode.scrollIntoView({ block: 'nearest', inline: 'nearest' }); // a long group list scrolls inside its track
        onChange(o.value);
      });
      items.set(o.value, { input, count });
      return h('label', { class: 'seg-item' }, input, h('span', { class: 'seg-text' }, h('span', { text: o.text }), count));
    }));
  }

  function update(opts, next = current) {
    const same = opts.length === items.size && opts.every((o) => items.has(o.value));
    const held = el.contains(document.activeElement);
    if (!same) build(opts);
    current = opts.some((o) => o.value === next) ? next : opts[0].value;
    for (const o of opts) {
      const item = items.get(o.value);
      item.input.checked = o.value === current;
      const n = o.count === undefined ? '' : String(o.count);
      if (item.count.textContent !== n) item.count.textContent = n;
    }
    if (held && !same) items.get(current).input.focus();
  }

  update(options, value);
  return { el, value: () => current, update };
}

/**
 * A button that opens a menu. Without `trigger` it is the round "more" button of a row; with one,
 * that element is the button (a dropdown that shows the current choice, say).
 * items: [{ text, onSelect, danger?, checked?, count? }], or a function giving them when the menu
 * opens; falsy ones are skipped. Items with `checked` form a one-of-many choice: the chosen one is ticked.
 * search: a placeholder (or a function giving one) puts a field on top that narrows the list as you
 * type; '' for none. align: which edge of the button the menu lines up with.
 * The menu lies over the page under its button (above when there is no room) and follows it; arrow
 * keys move, Enter chooses, Esc or a click elsewhere closes it and the focus returns to the button.
 */
export function menuButton({ label, items, trigger = null, search = '', align = 'end' }) {
  const btn = trigger || h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': label }, icon('more'));
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', 'false');
  let menu = null;
  let stops = []; // what Tab-less arrow keys walk through: the search field (if any), then the entries shown

  function close(refocus) {
    if (!menu) return;
    menu.remove();
    menu = null;
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', onScroll, true);
    if (refocus) btn.focus();
  }
  function onOutside(e) {
    if (menu && !menu.contains(e.target) && !btn.contains(e.target)) close(false);
  }
  function onScroll(e) {
    if (menu && !menu.contains(e.target)) place(); // the list inside the menu scrolls on its own
  }

  /** Under the button, or above it when the page ends first; kept inside the window. Gone when its button is. */
  function place() {
    if (!menu) return;
    const b = btn.getBoundingClientRect();
    if (b.bottom <= 0 || b.top >= window.innerHeight) { close(false); return; }
    const m = menu.getBoundingClientRect();
    const below = window.innerHeight - b.bottom - 14;
    const top = m.height <= below || below >= b.top - 14 ? b.bottom + 6 : Math.max(8, b.top - 6 - m.height);
    const left = Math.min(Math.max(8, align === 'start' ? b.left : b.right - m.width), Math.max(8, window.innerWidth - m.width - 8));
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  }

  function open(last) {
    const all = (typeof items === 'function' ? items() : items).filter(Boolean);
    const hint = typeof search === 'function' ? search() : search;
    const choice = all.some((it) => it.checked !== undefined);
    const list = h('div', { class: 'menu-list', role: 'menu', 'aria-label': label });
    const field = hint ? h('input', { class: 'input', type: 'search', placeholder: hint, 'aria-label': hint, autocomplete: 'off' }) : null;
    let entries = [];

    function fill() {
      const q = field ? field.value.trim().toLowerCase() : '';
      entries = all.filter((it) => !q || it.text.toLowerCase().includes(q)).map((it) => h('button', {
        type: 'button', class: `menu-item${it.danger ? ' danger' : ''}`, role: choice ? 'menuitemradio' : 'menuitem',
        'aria-checked': choice ? String(Boolean(it.checked)) : null,
        onclick: () => { close(true); it.onSelect(); },
      },
      choice && h('span', { class: 'menu-tick' }, it.checked && icon('check')),
      h('span', { class: 'menu-text', text: it.text }),
      it.count !== undefined && h('span', { class: 'menu-count mono', text: String(it.count) })));
      mount(list, entries.length ? entries : h('div', { class: 'menu-none', text: '没有匹配的' }));
      stops = field ? [field, ...entries] : entries;
    }

    menu = h('div', { class: `menu${field ? ' with-search' : ''}` }, field && h('div', { class: 'menu-search' }, field), list);
    fill();
    if (field) field.addEventListener('input', () => { fill(); place(); });
    menu.addEventListener('keydown', (e) => {
      const i = stops.indexOf(document.activeElement);
      const go = (n) => { e.preventDefault(); stops[(n + stops.length) % stops.length].focus(); };
      if (e.key === 'ArrowDown') go(i + 1);
      else if (e.key === 'ArrowUp') go(i - 1);
      else if (e.key === 'Home' && e.target !== field) go(field ? 1 : 0);
      else if (e.key === 'End' && e.target !== field) go(stops.length - 1);
      else if (e.key === 'Enter' && e.target === field) { e.preventDefault(); if (entries.length) entries[0].click(); } // the first match
      else if (e.key === 'Escape') { e.preventDefault(); close(true); } else if (e.key === 'Tab') close(false);
    });
    document.body.appendChild(menu);
    place();
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    // Focus: the search field where typing is the point (not on a touch screen, where it would raise
    // the keyboard over the list); else the chosen entry, else the first (or last, coming from below).
    const chosen = entries.find((el) => el.getAttribute('aria-checked') === 'true');
    const first = field && !window.matchMedia('(pointer: coarse)').matches ? field : chosen || entries[last ? entries.length - 1 : 0];
    if (first) { first.focus({ preventScroll: true }); first.scrollIntoView({ block: 'nearest' }); }
  }

  btn.addEventListener('click', () => (menu ? close(true) : open(false)));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!menu) open(e.key === 'ArrowUp'); }
  });
  return { el: btn, close: () => close(false) };
}
