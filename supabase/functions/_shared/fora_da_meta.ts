// Vendedores cujas vendas NÃO contam na meta da loja (ex.: venda de atacado).
// Configurado pela franqueadora em "Metas da rede" e guardado em painel_cache (chave abaixo):
//   { "SSS RIO PRETO": ["MARCIA"] }  → nome (ou parte do nome) do vendedor na VarejOnline, ou o id dele.
// A venda continua existindo (faturamento total, Equipe, DRE); só sai das contas de meta.
export const CHAVE_FORA_DA_META = 'meta_excluir_vendedores';

const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/\s+/g, ' ').trim();
let cfgCache: { t: number; d: Record<string, string[]> } | null = null;
const repsCache = new Map<string, { t: number; v: { ids: Set<string>; nomes: string[] } }>();

export async function lerForaDaMeta(sb: () => any, fresco = false): Promise<Record<string, string[]>> {
  if (!fresco && cfgCache && Date.now() - cfgCache.t < 120_000) return cfgCache.d;
  let d: Record<string, string[]> = {};
  try {
    const { data } = await sb().from('painel_cache').select('dados').eq('chave', CHAVE_FORA_DA_META).maybeSingle();
    if (data?.dados && typeof data.dados === 'object' && !Array.isArray(data.dados)) d = data.dados;
  } catch (_) { /* sem a tabela: ninguém fica de fora */ }
  cfgCache = { t: Date.now(), d };
  return d;
}

export function esquecerForaDaMeta() { cfgCache = null; repsCache.clear(); }

// ids dos vendedores (representantes) da loja que ficam fora da meta; nomes = como estão na VarejOnline
export async function idsForaDaMeta(sb: () => any, loja: string, listarRepresentantes: () => Promise<any[]>): Promise<{ ids: Set<string>; nomes: string[] }> {
  const cfg = await lerForaDaMeta(sb);
  const alvo = (Array.isArray(cfg[loja]) ? cfg[loja] : []).map(norm).filter(Boolean);
  if (!alvo.length) return { ids: new Set(), nomes: [] };
  const k = `${loja}|${alvo.join(',')}`;
  const c = repsCache.get(k);
  if (c && Date.now() - c.t < 6 * 3600_000) return c.v;
  let reps: any[] = [];
  try { reps = await listarRepresentantes(); } catch (_) { /* VarejOnline fora: usa só ids digitados */ }
  const ids = new Set<string>(), nomes: string[] = [];
  for (const r of reps) {
    const id = String(r?.id ?? ''); if (!id) continue;
    const n = norm(r?.nome ?? r?.nomeRepresentante ?? r?.descricao);
    if (alvo.some((a) => a === id || (a.length >= 3 && n.includes(a)))) { ids.add(id); nomes.push(String(r?.nome ?? id)); }
  }
  for (const a of alvo) if (/^\d+$/.test(a)) ids.add(a);
  const v = { ids, nomes };
  if (reps.length) repsCache.set(k, { t: Date.now(), v });
  return v;
}

// quanto de uma venda (saída) é de vendedor fora da meta
export function valorForaDaMeta(sd: any, ids: Set<string>): number {
  if (!ids.size) return 0;
  let f = 0;
  for (const it of sd?.mercadorias ?? []) if (it?.idRepresentante != null && ids.has(String(it.idRepresentante))) f += Number(it.valorTotal ?? 0);
  return f;
}
