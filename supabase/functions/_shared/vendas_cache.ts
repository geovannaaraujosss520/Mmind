// Insight SSS · cache das vendas (saídas) da VarejOnline por loja e dia — usado pelas duas Edge Functions.
//
// Todo dia lido da VarejOnline fica guardado em vendas_cache_dias e vale por um tempo que depende da idade do dia:
//   hoje: 5 min · ontem: 1 h · últimos 7 dias: 6 h (cancelamentos e ajustes tardios) · mais antigos: para sempre.
// Assim várias telas/pessoas abertas no mesmo intervalo não repetem as mesmas consultas à VarejOnline.
// Sem a tabela (SQL não rodado), tudo continua ao vivo como antes.

export type BuscarPaginas = (url: string, token: string, onPage: (pg: any[]) => void) => Promise<unknown>;

export type Medicao = {
  inicio: number;
  varejo: { chamadas: number; paginas: number; ms: number };
  cache: { diasDoCache: number; diasBaixados: number; diasAoVivo: number; ms: number };
  centralMs: number;
};
export const novaMedicao = (): Medicao => ({ inicio: Date.now(), varejo: { chamadas: 0, paginas: 0, ms: 0 }, cache: { diasDoCache: 0, diasBaixados: 0, diasAoVivo: 0, ms: 0 }, centralMs: 0 });
// Medição da requisição atual (aproximada se a mesma instância atender duas requisições ao mesmo tempo).
export let medicao: Medicao = novaMedicao();
export function reiniciarMedicao() { medicao = novaMedicao(); return medicao; }
export function resumoMedicao() {
  const m = medicao;
  return { totalMs: Date.now() - m.inicio, varejoMs: m.varejo.ms, varejoChamadas: m.varejo.chamadas, varejoPaginas: m.varejo.paginas,
    cacheMs: m.cache.ms, diasDoCache: m.cache.diasDoCache, diasBaixados: m.cache.diasBaixados, diasAoVivo: m.cache.diasAoVivo, centralMs: m.centralMs };
}

// Na VarejOnline o valorTotal do item é o valor ANTES do desconto (preço × quantidade). O que a loja
// faturou é valorTotal − desconto + acréscimo (= valorLiquido da venda; "Vlr. faturado" no relatório).
// Todas as telas recebem o item já com valorTotal = líquido e valorBruto = o de antes do desconto.
// Cópia (não altera o objeto original): o cache continua guardando o valor como veio da VarejOnline.
export function comValorLiquido(sd: any) {
  const its = sd?.mercadorias;
  if (!Array.isArray(its) || !its.length || its[0]?.valorBruto != null) return sd;
  return { ...sd, mercadorias: its.map((it: any) => {
    const bruto = Number(it.valorTotal ?? 0);
    const desc = Math.max(0, Number(it.valorTotalDesconto ?? it.valorDescontoItem ?? 0));
    const acr = Math.max(0, Number(it.valorTotalAcrescimo ?? 0));
    return { ...it, valorBruto: bruto, valorTotal: Math.round((bruto - desc + acr) * 100) / 100 };
  }) };
}

// Guarda só os campos que alguma tela usa (o objeto da VarejOnline é bem maior).
export const compactarVenda = (sd: any) => ({
  id: sd.id, numeroDocumento: sd.numeroDocumento, cancelado: sd.cancelado, tipoSaida: sd.tipoSaida,
  data: sd.data ?? sd.dataSaida ?? sd.dataEmissao,
  entidade: sd.entidade ? { id: sd.entidade.id, nome: sd.entidade.nome } : undefined, entidadeId: sd.entidadeId,
  terceiro: sd.terceiro ? { id: sd.terceiro.id, nome: sd.terceiro.nome, documento: sd.terceiro.documento } : undefined,
  mercadorias: (sd.mercadorias ?? []).map((it: any) => ({
    produto: it.produto ? { id: it.produto.id, descricao: it.produto.descricao, codigoSistema: it.produto.codigoSistema, codigoBarras: it.produto.codigoBarras } : null,
    quantidade: it.quantidade, valorCusto: it.valorCusto, valorTotal: it.valorTotal, valorTotalDesconto: it.valorTotalDesconto,
    valorDescontoItem: it.valorDescontoItem, valorTotalAcrescimo: it.valorTotalAcrescimo, idRepresentante: it.idRepresentante,
  })),
});

// No banco, a descrição do produto vai uma vez por dia (dicionário), não em cada item: ocupa ~40% menos.
function empacotar(lista: any[], e = '') {
  const p: Record<string, any[]> = {};
  const s = lista.map((sd) => ({ ...sd, mercadorias: (sd.mercadorias ?? []).map((it: any) => {
    const pr = it.produto; if (!pr) return { ...it, produto: undefined };
    const id = String(pr.id); if (!p[id]) p[id] = [pr.descricao ?? null, pr.codigoSistema ?? null, pr.codigoBarras ?? null];
    return { ...it, produto: undefined, p: pr.id };
  }) }));
  return e ? { v: 2, e, p, s } : { v: 1, p, s };
}
function desempacotar(x: any): any[] {
  if (Array.isArray(x)) return x;
  if (!x || !Array.isArray(x.s)) return [];
  const p = x.p ?? {};
  return x.s.map((sd: any) => ({ ...sd, mercadorias: (sd.mercadorias ?? []).map((it: any) => {
    if (it.p == null) return { ...it, produto: null };
    const d = p[String(it.p)] ?? [];
    const { p: id, ...resto } = it;
    return { ...resto, produto: { id, descricao: d[0] ?? undefined, codigoSistema: d[1] ?? undefined, codigoBarras: d[2] ?? undefined } };
  }) }));
}

// Dia da venda (AAAA-MM-DD) a partir da data da VarejOnline ("dd-mm-aaaa ..." ou "aaaa-mm-dd ...").
export function diaDaVenda(sd: any): string | null {
  const t = String(sd?.data ?? sd?.dataSaida ?? sd?.dataEmissao ?? '').trim();
  let m = t.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const br = (dia: string) => `${dia.slice(8, 10)}-${dia.slice(5, 7)}-${dia.slice(0, 4)}`;
const maisDias = (dia: string, n: number) => { const d = new Date(`${dia}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
// "Hoje" no Brasil (UTC-3), independente do fuso do servidor.
const hojeBrasil = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);

let tabelaOk: boolean | null = null;

type Opcoes = {
  sb: () => any; buscarPaginas: BuscarPaginas; apiBase: string; token: string; loja: string | null;
  dIni: Date; dFim: Date; onSaida: (sd: any) => void; janelaDias?: number; conc?: number;
  prazo?: number; // (pre-aquecimento) não começa janelas novas depois deste horário; devolve completo=false
  soAquecer?: boolean; // (pre-aquecimento) só confere quais dias já estão guardados, sem ler as vendas
};

export async function saidasComCache(o: Opcoes): Promise<boolean> {
  const janelaDias = o.janelaDias ?? 15, conc = o.conc ?? 4;
  const ini = iso(o.dIni), fim = iso(o.dFim);
  if (ini > fim) return true;
  let completo = true;
  const noPrazo = () => !o.prazo || Date.now() < o.prazo;
  const vistos = new Set<string>();
  const emitir = (sd: any) => {
    const k = sd.id != null ? `i${sd.id}` : `d${sd.numeroDocumento}|${sd.data ?? ''}|${sd.entidade?.id ?? ''}`;
    if (vistos.has(k)) return;
    vistos.add(k); o.onSaida(comValorLiquido(sd));
  };
  const baixar = async (de: string, ate: string, cada: (sd: any) => void) => {
    const t0 = Date.now(); medicao.varejo.chamadas++;
    try {
      await o.buscarPaginas(`${o.apiBase}/saidas?desde=${br(de)}&ate=${br(ate)}`, o.token, (pg) => { medicao.varejo.paginas++; for (const sd of pg) cada(sd); });
    } finally { medicao.varejo.ms += Date.now() - t0; }
  };
  const emParalelo = async (tarefas: (() => Promise<void>)[]) => {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(conc, tarefas.length) }, async () => { while (i < tarefas.length) { if (!noPrazo()) { completo = false; return; } await tarefas[i++](); } }));
  };
  const janelas = (de: string, ate: string) => {
    const out: [string, string][] = [];
    for (let a = de; a <= ate; a = maisDias(a, janelaDias + 1)) { const b = maisDias(a, janelaDias); out.push([a, b < ate ? b : ate]); }
    return out;
  };

  const hojeD = hojeBrasil(), ontemD = maisDias(hojeD, -1);
  const fimFechado = fim < hojeD ? fim : hojeD; // o cache agora cobre até hoje (com validade curta)
  const usarCache = !!o.loja && tabelaOk !== false && ini <= fimFechado;
  // Loja que divide o token: os dias só valem se foram guardados já separados por unidade (mesmo escopo).
  const escopo = usarCache ? await escopoDaChave(o.apiBase, o.token) : '';

  // 1) Dias fechados: do cache; o que faltar é baixado e guardado
  if (usarCache) {
    const t0 = Date.now();
    const doCache = new Map<string, any[]>();
    const recente = maisDias(hojeD, -7), agoraMs = Date.now();
    const validadeMs = (dia: string) => dia >= hojeD ? 5 * 60_000 : dia === ontemD ? 60 * 60_000 : dia >= recente ? 6 * 3600_000 : Infinity;
    try {
      for (let a = ini; a <= fimFechado; a = maisDias(a, 31)) {
        const b = maisDias(a, 30) < fimFechado ? maisDias(a, 30) : fimFechado;
        const r = await o.sb().from('vendas_cache_dias').select(o.soAquecer ? 'dia, atualizado_em, e:saidas->>e' : 'dia, saidas, atualizado_em').eq('loja', o.loja).gte('dia', a).lte('dia', b);
        if (r.error) throw r.error;
        tabelaOk = true;
        for (const row of r.data ?? []) {
          const dia = String(row.dia).slice(0, 10);
          if (agoraMs - Date.parse(String(row.atualizado_em)) > validadeMs(dia)) continue; // passou da validade: relê
          if (String((o.soAquecer ? row.e : row.saidas?.e) ?? '') !== escopo) continue; // guardado com outro escopo (ex.: unidades juntas): relê
          doCache.set(dia, o.soAquecer ? [] : desempacotar(row.saidas));
        }
      }
    } catch (_) { tabelaOk = false; doCache.clear(); }
    medicao.cache.ms += Date.now() - t0;

    if (tabelaOk) {
      for (const [, lista] of doCache) for (const sd of lista) emitir(sd);
      medicao.cache.diasDoCache += doCache.size;
      // dias que faltam -> trechos contínuos -> janelas
      const faltam: string[] = [];
      for (let d = ini; d <= fimFechado; d = maisDias(d, 1)) if (!doCache.has(d)) faltam.push(d);
      const trechos: [string, string][] = [];
      for (const d of faltam) { const u = trechos.at(-1); if (u && maisDias(u[1], 1) === d) u[1] = d; else trechos.push([d, d]); }
      const tarefas = trechos.flatMap(([a, b]) => janelas(a, b)).map(([a, b]) => async () => {
        const porDia = new Map<string, any[]>();
        for (let d = a; d <= b; d = maisDias(d, 1)) porDia.set(d, []);
        let confiavel = true;
        await baixar(a, b, (sd) => {
          const c = compactarVenda(sd), dia = diaDaVenda(sd);
          if (!dia || !porDia.has(dia)) confiavel = false; else porDia.get(dia)!.push(c);
          emitir(c);
        });
        medicao.cache.diasBaixados += porDia.size;
        if (!confiavel) return; // data fora do esperado: não guarda (na próxima vez baixa de novo)
        const agora = new Date().toISOString();
        const linhas = [...porDia.entries()].map(([dia, saidas]) => ({ loja: o.loja, dia, saidas: empacotar(saidas, escopo), qtd: saidas.length, atualizado_em: agora }));
        for (let k = 0; k < linhas.length; k += 7) {
          const { error } = await o.sb().from('vendas_cache_dias').upsert(linhas.slice(k, k + 7), { onConflict: 'loja,dia' });
          if (error) break;
        }
      });
      await emParalelo(tarefas);
    }
  }

  // 2) Sem cache (sem a tabela ou sem loja): tudo ao vivo
  const inicioVivo = usarCache && tabelaOk ? maisDias(fim, 1) : ini;
  if (inicioVivo <= fim && !o.prazo) {
    let dias = 0; for (let d = inicioVivo; d <= fim; d = maisDias(d, 1)) dias++;
    medicao.cache.diasAoVivo += dias;
    await emParalelo(janelas(inicioVivo, fim).map(([a, b]) => () => baixar(a, b, (sd) => emitir(compactarVenda(sd)))));
  }
  return completo && (!usarCache || tabelaOk !== false);
}

// ---- Estoque (saldos) guardado 10 minutos na memória da função ----
// A Central de Decisão e as telas abertas em seguida pedem o mesmo estoque várias vezes; dentro de 10 min
// ele é reaproveitado. Guarda só os campos usados (quantidade, unidade e identificação do produto).
const cacheSaldos = new Map<string, { t: number; itens: any[] }>();
const compactarSaldo = (sl: any) => ({ quantidade: sl.quantidade, entidade: sl.entidade ? { id: sl.entidade.id, nome: sl.entidade.nome } : undefined,
  produto: sl.produto ? { id: sl.produto.id, descricao: sl.produto.descricao, codigoSistema: sl.produto.codigoSistema, codigoInterno: sl.produto.codigoInterno, codigoBarras: sl.produto.codigoBarras } : undefined });
export async function saldosComCache(buscarPaginas: BuscarPaginas, url: string, token: string, onPage: (pg: any[]) => void): Promise<any[]> {
  const k = `${token}|${url}`, c = cacheSaldos.get(k);
  if (c && Date.now() - c.t < 10 * 60_000) { onPage(c.itens); return c.itens; }
  const itens: any[] = [];
  const t0 = Date.now(); medicao.varejo.chamadas++;
  try { await buscarPaginas(url, token, (pg) => { medicao.varejo.paginas++; const cp = pg.map(compactarSaldo); itens.push(...cp); onPage(cp); }); }
  finally { medicao.varejo.ms += Date.now() - t0; }
  if (cacheSaldos.size > 60) cacheSaldos.clear();
  cacheSaldos.set(k, { t: Date.now(), itens });
  return itens; // como o fetchAllPages: devolve a lista (há quem use o retorno)
}

// ---- Lojas que dividem o mesmo token da VarejOnline (duas unidades, CNPJs diferentes) ----
// Ex.: Brasília 1 e 2 usam o mesmo token. Sem filtro, a VarejOnline devolve as vendas e o estoque das duas
// unidades juntas. Para essas lojas, a "chave" usada nas funções é token + nome da loja; na hora de chamar a
// VarejOnline ela vira o token de verdade + o parâmetro entidades=<ids da unidade>, achados pelo CNPJ da loja.
const SEP = '#loja=';
const soDig = (s: unknown) => String(s ?? '').replace(/\D/g, '');
const cnpjPorLoja = new Map<string, string>();
const lojaPorChave = new Map<string, string>();
const comFiltroEntidade = /\/(saidas|entradas|saldos-mercadorias|contas-pagar|contas-receber)(\?|$)/;

// Recebe as linhas de lojas_config (nome, token, cnpj) e devolve { nome: chave }.
export function registrarLojas(linhas: { nome: string; token: string | null; cnpj?: string | null }[]): Record<string, string> {
  const uso = new Map<string, number>();
  for (const r of linhas) if (r.token) uso.set(r.token, (uso.get(r.token) ?? 0) + 1);
  const m: Record<string, string> = {};
  for (const r of linhas) {
    if (!r.token) { m[r.nome] = r.token as any; continue; }
    const chave = (uso.get(r.token) ?? 0) > 1 ? `${r.token}${SEP}${encodeURIComponent(r.nome)}` : r.token;
    m[r.nome] = chave;
    lojaPorChave.set(chave, r.nome);
    cnpjPorLoja.set(r.nome, soDig(r.cnpj));
  }
  return m;
}
export const lojaDaChave = (chave: string) => lojaPorChave.get(chave) ?? null;
export function abrirChave(chave: string): { token: string; loja: string | null } {
  const i = String(chave ?? '').indexOf(SEP);
  return i < 0 ? { token: chave, loja: null } : { token: chave.slice(0, i), loja: decodeURIComponent(chave.slice(i + SEP.length)) };
}

const cacheEntidades = new Map<string, { t: number; p: Promise<string[]> }>();
// Os ids das entidades de um CNPJ praticamente não mudam: ficam guardados em painel_cache ('entidades:<cnpj>').
// Assim uma VarejOnline lenta (timeout) não derruba a loja: usa o que já foi achado antes.
let bancoEntidades: (() => any) | null = null;
export function usarBancoEntidades(sb: () => any) { bancoEntidades = sb; }
async function lerEntidadesSalvas(cnpj: string): Promise<{ ids: string[]; quando: number } | null> {
  if (!bancoEntidades) return null;
  try {
    const { data } = await bancoEntidades().from('painel_cache').select('dados, atualizado_em').eq('chave', `entidades:${cnpj}`).maybeSingle();
    const ids = Array.isArray(data?.dados) ? data.dados.map(String) : [];
    return ids.length ? { ids, quando: Date.parse(data.atualizado_em) || 0 } : null;
  } catch (_) { return null; }
}
async function salvarEntidades(cnpj: string, ids: string[]) {
  if (!bancoEntidades || !ids.length) return;
  try { await bancoEntidades().from('painel_cache').upsert({ chave: `entidades:${cnpj}`, dados: ids, atualizado_em: new Date().toISOString() }, { onConflict: 'chave' }); } catch (_) { /* sem a tabela */ }
}
async function jsonVarejo(url: string, ms = 45000): Promise<any[]> {
  let ultimo: unknown = null;
  for (let tent = 0; tent < 2; tent++) { // VarejOnline às vezes demora: tenta de novo uma vez
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
      if (!r.ok) throw new Error(String(r.status));
      const j = await r.json();
      return Array.isArray(j) ? j : (j.items ?? j.dados ?? []);
    } catch (e) { ultimo = e; }
  }
  throw ultimo;
}
async function descobrirEntidades(apiBase: string, token: string, cnpj: string): Promise<string[]> {
  const ids = new Set<string>();
  // 1) Pelo cadastro de empresas (cada empresa tem CNPJ e a lista das suas entidades): resposta pequena e rápida.
  try {
    for (let inicio = 0, n = 0; n < 10; n++) {
      const pg = await jsonVarejo(`${apiBase}/empresas?inicio=${inicio}&quantidade=100&token=${token}`);
      for (const e of pg) if (soDig(e?.documento) === cnpj) {
        for (const en of e.entidades ?? []) if (en?.id != null && !en.excluida) ids.add(String(en.id));
        if (!ids.size && e.idEntidadePrincipal != null) ids.add(String(e.idEntidadePrincipal));
      }
      if (ids.size || pg.length < 100) break;
      inicio += pg.length;
    }
  } catch (_) { /* sem acesso a empresas: tenta pelas vendas */ }
  if (ids.size) return [...ids];
  // 2) Pelas vendas recentes: cada venda traz entidade { id, documento } — é o CNPJ da própria unidade.
  try {
    const hoje = new Date(Date.now() - 3 * 3600_000), de = new Date(hoje.getTime() - 45 * 86400_000);
    const f = (d: Date) => d.toISOString().slice(0, 10).split('-').reverse().join('-');
    for (let inicio = 0, n = 0; n < 20; n++) {
      const pg = await jsonVarejo(`${apiBase}/saidas?desde=${f(de)}&ate=${f(hoje)}&inicio=${inicio}&quantidade=100&token=${token}`);
      for (const sd of pg) if (sd?.entidade?.id != null && soDig(sd.entidade.documento) === cnpj) ids.add(String(sd.entidade.id));
      if (ids.size || pg.length < 100) break;
      inicio += pg.length;
    }
  } catch (_) { /* VarejOnline fora/lenta */ }
  return [...ids];
}
export async function entidadesDaLoja(apiBase: string, token: string, loja: string): Promise<string[]> {
  const cnpj = cnpjPorLoja.get(loja) ?? '';
  if (cnpj.length !== 14) throw new Error(`A loja ${loja} usa o mesmo token da VarejOnline de outra unidade. Cadastre o CNPJ dela em Lojas para separar os números de cada unidade.`);
  const k = `${token}|${cnpj}`, c = cacheEntidades.get(k);
  if (c && Date.now() - c.t < 6 * 3600_000) return c.p;
  const p = (async () => {
    const salvo = await lerEntidadesSalvas(cnpj);
    if (salvo && Date.now() - salvo.quando < 7 * 86400_000) return salvo.ids; // achado há menos de 7 dias
    const ids = await descobrirEntidades(apiBase, token, cnpj);
    if (ids.length) { await salvarEntidades(cnpj, ids); return ids; }
    if (salvo) return salvo.ids; // VarejOnline não respondeu: fica com o último achado
    throw new Error(`A loja ${loja} usa o mesmo token de outra unidade e o CNPJ ${cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')} não foi encontrado nessa conta da VarejOnline (ou ela não respondeu a tempo). Confira o CNPJ da loja em Lojas.`);
  })();
  p.catch(() => cacheEntidades.delete(k));
  cacheEntidades.set(k, { t: Date.now(), p });
  return p;
}
// Prepara uma chamada à VarejOnline a partir da chave: token de verdade, URL com entidades=... (quando a loja
// divide o token) e um filtro que descarta itens de outra unidade (caso a API ignore o parâmetro).
export async function prepararChamada(url: string, chave: string): Promise<{ url: string; token: string; filtrar: (itens: any[]) => any[]; entidades: string[] | null }> {
  const { token, loja } = abrirChave(chave);
  if (!loja) return { url, token, filtrar: (x) => x, entidades: null };
  const caminho = url.split('?')[0];
  const apiBase = caminho.slice(0, caminho.lastIndexOf('/'));
  const ids = await entidadesDaLoja(apiBase, token, loja);
  const set = new Set(ids);
  let u = url;
  if (comFiltroEntidade.test(caminho)) {
    if (/[?&]entidades=/.test(u)) {
      // já veio com entidades (ex.: estoque pedido pela unidade que vendeu): fica só com as desta loja
      u = u.replace(/([?&]entidades=)([^&]*)/, (_m, a, v) => { const f = v.split(',').filter((x: string) => set.has(x)); return a + (f.length ? f : ids).join(','); });
    } else u += `${u.includes('?') ? '&' : '?'}entidades=${ids.join(',')}`;
  }
  const filtrar = (itens: any[]) => itens.filter((it) => {
    const e = it?.entidade?.id ?? it?.entidadeId ?? it?.idEntidade;
    return e == null || set.has(String(e));
  });
  return { url: u, token, filtrar, entidades: ids };
}
// Escopo gravado junto com cada dia no cache: '' para loja com token só dela; ids das entidades quando divide.
async function escopoDaChave(apiBase: string, chave: string): Promise<string> {
  const { token, loja } = abrirChave(chave);
  if (!loja) return '';
  return (await entidadesDaLoja(apiBase, token, loja)).slice().sort().join(',');
}
