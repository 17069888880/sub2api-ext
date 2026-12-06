// Two small controls the pages share: a segmented control and an overflow ("more") menu.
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
 * A round "more" button that opens a menu of actions. items: [{ text, onSelect, danger? }] (falsy ones are skipped).
 * The menu is laid over the page under the button (above it when there is no room); arrow keys move,
 * Enter chooses, Esc or a click elsewhere closes it and the focus returns to the button.
 */
export function menuButton({ label, items }) {
  const btn = h('button', { type: 'button', class: 'btn btn-icon', 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': 'false' }, icon('more'));
  let menu = null;

  function close(refocus) {
    if (!menu) return;
    menu.remove();
    menu = null;
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onMove);
    window.removeEventListener('scroll', onMove, true);
    if (refocus) btn.focus();
  }
  function onOutside(e) {
    if (menu && !menu.contains(e.target) && !btn.contains(e.target)) close(false);
  }
  function onMove() { close(false); }

  function open(last) {
    const entries = items.filter(Boolean).map((it) => h('button', {
      type: 'button', class: `menu-item${it.danger ? ' danger' : ''}`, role: 'menuitem', text: it.text,
      onclick: () => { close(true); it.onSelect(); },
    }));
    menu = h('div', { class: 'menu', role: 'menu', 'aria-label': label }, entries);
    menu.addEventListener('keydown', (e) => {
      const i = entries.indexOf(document.activeElement);
      const go = (n) => { e.preventDefault(); entries[(n + entries.length) % entries.length].focus(); };
      if (e.key === 'ArrowDown') go(i + 1);
      else if (e.key === 'ArrowUp') go(i - 1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(entries.length - 1);
      else if (e.key === 'Escape') { e.preventDefault(); close(true); } else if (e.key === 'Tab') close(false);
    });
    document.body.appendChild(menu);
    // Under the button, right edges aligned; above it when the page ends first. Kept inside the window.
    const b = btn.getBoundingClientRect();
    const m = menu.getBoundingClientRect();
    const top = b.bottom + 6 + m.height > window.innerHeight - 8 ? Math.max(8, b.top - 6 - m.height) : b.bottom + 6;
    const left = Math.min(Math.max(8, b.right - m.width), window.innerWidth - m.width - 8);
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('resize', onMove);
    window.addEventListener('scroll', onMove, true);
    entries[last ? entries.length - 1 : 0].focus({ preventScroll: true });
  }

  btn.addEventListener('click', () => (menu ? close(true) : open(false)));
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (!menu) open(e.key === 'ArrowUp'); }
  });
  return { el: btn, close: () => close(false) };
}
