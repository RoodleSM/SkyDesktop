/** Conforto de mouse no PC: a roda rola as fileiras horizontais e Ctrl+K abre a busca da Loja. */
document.addEventListener("wheel", (e) => {
  if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  const row = (e.target as HTMLElement | null)?.closest?.<HTMLElement>(".hrow, .recent, .cats");
  if (!row || row.scrollWidth <= row.clientWidth) return;
  const max = row.scrollWidth - row.clientWidth;
  const next = Math.min(max, Math.max(0, row.scrollLeft + e.deltaY));
  if (next === row.scrollLeft) return; // já no limite: deixa a página rolar
  e.preventDefault();
  row.scrollLeft = next;
}, { passive: false });

window.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.code !== "KeyK") return;
  const lib = document.getElementById("view-library");
  if (!lib || lib.hidden) return;
  e.preventDefault();
  document.getElementById("nav-store")?.click();
  setTimeout(() => document.getElementById("search")?.focus(), 0);
});
