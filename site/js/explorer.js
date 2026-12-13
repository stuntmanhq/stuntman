// Instant search on the explorer: filters the list as you type.
const input = document.getElementById('xp-search');
const items = [...document.querySelectorAll('#xp-list .xp-item')];
const empty = document.getElementById('xp-empty');
if (input) {
  const filter = () => {
    const q = input.value.trim().toLowerCase();
    let shown = 0;
    for (const li of items) {
      const hit = !q || q.split(/\s+/).every((w) => li.dataset.search.includes(w));
      li.hidden = !hit;
      if (hit) shown++;
    }
    empty.hidden = shown > 0;
  };
  input.addEventListener('input', filter);
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement !== input && !/input|textarea/i.test(document.activeElement?.tagName ?? '')) {
      e.preventDefault();
      input.focus();
    }
  });
}
