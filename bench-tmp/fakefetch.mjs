// Loaded with --import into the real CLI: answers TMDB lookups in memory, nothing reaches the network.
globalThis.fetch = async (input) => { const u = new URL(String(input.url ?? input)); const j = (d) => new Response(JSON.stringify(d), { headers: { "Content-Type": "application/json" } });
  if (u.pathname === "/3/search/movie") { const t = u.searchParams.get("query"); const id = Number(t.replace(/\D/g, "")) || 1; return j({ results: [{ id, title: t + " Final", release_date: "2001-05-04" }] }); }
  return new Response("{}", { status: 404 }); };
