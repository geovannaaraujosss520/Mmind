// Supabase Edge Function: sss-mastermind
// Painel único com 7 módulos, consultando a API da VarejOnline (um token por loja) e o próprio
// banco Postgres do Supabase (metas, benchmark e cadastro de lojas):
//   - recorrente : recomendação de compra recorrente (histórico recente + estoque + % crescimento)
//   - sazonal    : mais vendidos por período/ano (ex: Out-Dez de anos anteriores)
//   - estoque    : alertas de estoque baixo / muito alto, por dias de cobertura
//   - financeiro : DRE por competência (receita, CMV, despesas por categoria) + bandeiras + metas
//   - metas      : salvar/listar a meta de faturamento de cada loja, por mês/ano
//   - benchmark  : compara lojas normalizando por população local e tempo de abertura
//   - lojas      : cadastro de unidades (nome, CNPJ, token) — pelo próprio painel, sem terminal
//
// As lojas (nome/CNPJ/token) ficam na tabela lojas_config (ver lojas_config.sql), não mais num
// secret — assim dá pra cadastrar loja nova direto no painel, sem redeploy.
//
// Variáveis de ambiente (supabase secrets set):
//   VAREJONLINE_API_BASE  -> https://integrador.varejonline.com.br/apps/api
//   APP_PASSCODE          -> (opcional, recomendado) senha exigida no header x-app-passcode
//   ALLOWED_ORIGIN        -> (opcional) restringe CORS a um domínio específico (ex: seu Netlify).
//                            Sem esse secret, aceita chamadas de qualquer origem (menos seguro).
//
// SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY são injetados automaticamente pelo Supabase em toda
// Edge Function do mesmo projeto — não precisa configurar esses dois.
//
// Todas as chamadas são POST com { "modulo": "recorrente"|"sazonal"|"estoque"|"financeiro"|"metas"|"benchmark"|"lojas", ...params }.
// GET (sem body) lista as lojas ativas configuradas.
//
// Limites do Supabase (erro 546 = tempo/memória): o painel consulta UMA loja por chamada
// (lojas: [nome]) e junta os resultados no navegador. O benchmark tem ainda a ação
// "agrupar", que recebe as métricas de todas as lojas e calcula faixas e grupos.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { mascararErrosConfig } from "../_shared/erros_config.ts";
import { idsForaDaMeta, valorForaDaMeta } from "../_shared/fora_da_meta.ts";
import { saidasComCache, saldosComCache, registrarLojas, usarBancoEntidades, lojaDaChave, prepararChamada, reiniciarMedicao, resumoMedicao } from "../_shared/vendas_cache.ts";


// ALLOWED_ORIGIN aceita varios enderecos separados por virgula (ex.: GitHub Pages + servidor Node).
// localhost sempre pode (painel rodando no computador com node server.js).
const ORIGENS_PERMITIDAS = String(Deno.env.get('ALLOWED_ORIGIN') || '*').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
function origemPermitida(req: Request): string {
  if (ORIGENS_PERMITIDAS.includes('*')) return '*';
  const o = (req.headers.get('origin') ?? '').replace(/\/+$/, '');
  // dominio da rede (ex.: https://insight.santosantosantofranquia.com.br) sempre pode
  if (o && (ORIGENS_PERMITIDAS.includes(o) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o) || /^https:\/\/([a-z0-9-]+\.)*santosantosantofranquia\.com\.br$/.test(o))) return o;
  return ORIGENS_PERMITIDAS[0];
}
const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": ORIGENS_PERMITIDAS.includes("*") ? "*" : ORIGENS_PERMITIDAS[0],
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-app-passcode",
};

function getSupabaseAdmin() {
  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  return createClient(url, key);
}
const clienteAcesso = getSupabaseAdmin;

// =====================================================================
// ACESSO — login por usuário (Supabase Auth) + senha do time (transição)
// Papéis: admin (tudo), equipe (rede toda), franqueado (só as lojas liberadas).
// Secret LOGIN_OBRIGATORIO=true desliga a senha do time.
// (bloco idêntico em sss-compras e sss-mastermind)
// =====================================================================
type Acesso = { tipo: 'usuario' | 'senha'; userId?: string; email?: string; nome: string; papel: 'admin' | 'equipe' | 'franqueado' | 'colaborador'; lojas: string[]; todas: boolean; trocarSenha?: boolean; modulos?: string[] };
class ErroAcesso extends Error { constructor(msg: string, public status = 403) { super(msg); } }
const cacheAcesso = new Map<string, { quando: number; acesso: Acesso }>();

function iguaisSeguro(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let dif = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) dif |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return dif === 0;
}
const errosPorIp = new Map<string, { n: number; ate: number }>();
async function freioTentativa(req: Request) {
  const ip = (req.headers.get('x-forwarded-for') ?? req.headers.get('cf-connecting-ip') ?? '?').split(',')[0].trim(), agora = Date.now(), e = errosPorIp.get(ip);
  const n = e && agora - e.ate < 15 * 60_000 ? e.n + 1 : 1;
  errosPorIp.set(ip, { n, ate: agora }); if (errosPorIp.size > 5000) errosPorIp.clear();
  await new Promise((ok) => setTimeout(ok, Math.min(8000, 400 * n)));
}
// O login vale 24 h: o token do Supabase traz em "amr" a hora em que a pessoa digitou a senha
// (a renovação automática do token não muda essa hora).
const LOGIN_VALIDADE_MS = 24 * 3600_000;
function loginVencido(jwt: string): boolean {
  try {
    const b64 = jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const p = JSON.parse(atob(b64 + '='.repeat((4 - b64.length % 4) % 4)));
    const ts = Math.max(0, ...(Array.isArray(p.amr) ? p.amr : []).map((x: any) => Number(x?.timestamp) || 0));
    return ts > 0 && Date.now() - ts * 1000 > LOGIN_VALIDADE_MS;
  } catch (_) { return false; }
}
async function obterAcesso(req: Request): Promise<Acesso> {
  const auth = req.headers.get('authorization') ?? '';
  const jwt = /^bearer /i.test(auth) ? auth.slice(7).trim() : '';
  const chavesPublicas = [Deno.env.get('SUPABASE_ANON_KEY'), Deno.env.get('SUPABASE_PUBLISHABLE_KEY')].filter(Boolean);
  if (jwt && !chavesPublicas.includes(jwt)) {
    if (loginVencido(jwt)) throw new ErroAcesso('Sua sessão terminou: o acesso vale por 24 horas. Entre de novo.', 401);
    const c = cacheAcesso.get(jwt);
    if (c && Date.now() - c.quando < 60000) return c.acesso;
    const adm = clienteAcesso();
    const { data, error } = await adm.auth.getUser(jwt);
    if (error || !data?.user) throw new ErroAcesso('Sua sessão expirou. Entre de novo.', 401);
    const { data: p, error: e2 } = await adm.from('usuarios_painel').select('*').eq('user_id', data.user.id).maybeSingle();
    if (e2) throw new ErroAcesso(`Erro ao ler o perfil do usuário: ${e2.message}`, 500);
    if (!p || !p.ativo) throw new ErroAcesso('Seu usuário não tem acesso ao painel. Fale com o administrador.', 403);
    const papel = (['admin', 'equipe', 'franqueado', 'colaborador'].includes(p.papel) ? p.papel : 'franqueado') as Acesso['papel'];
    const acesso: Acesso = { tipo: 'usuario', userId: data.user.id, email: data.user.email ?? '', nome: p.nome || data.user.email || 'usuário', papel, lojas: p.lojas ?? [], todas: papel === 'admin' || papel === 'equipe', trocarSenha: !!p.trocar_senha };
    if (papel === 'colaborador') acesso.modulos = ['inicio', ...(Array.isArray(p.modulos) ? p.modulos.map(String) : [])];
    cacheAcesso.set(jwt, { quando: Date.now(), acesso });
    return acesso;
  }
  const obrigatorio = String(Deno.env.get('LOGIN_OBRIGATORIO') ?? '').toLowerCase() === 'true';
  const esperado = Deno.env.get('APP_PASSCODE');
  const enviado = req.headers.get('x-app-passcode') ?? '';
  if (!obrigatorio && esperado && enviado && iguaisSeguro(enviado, esperado)) return { tipo: 'senha', nome: 'Senha do time', papel: 'admin', lojas: [], todas: true };
  if (enviado && esperado) await freioTentativa(req);
  if (!obrigatorio && !esperado) return { tipo: 'senha', nome: 'Acesso livre', papel: 'admin', lojas: [], todas: true };
  throw new ErroAcesso(obrigatorio ? 'Entre com seu e-mail e senha.' : 'Senha de acesso inválida ou ausente.', 401);
}
// Lojas que o usuário pode consultar (null = todas). Franqueado: só as liberadas.
function lojasDoAcesso(a: Acesso, pedidas: unknown): string[] | null {
  const lista = Array.isArray(pedidas) ? pedidas.map(String).filter(Boolean) : [];
  if (a.todas) return lista.length ? lista : null;
  const ok = (lista.length ? lista : a.lojas).filter((l) => a.lojas.includes(l));
  if (!ok.length) throw new ErroAcesso(a.lojas.length ? 'Sem acesso a esta loja.' : 'Nenhuma loja liberada para o seu usuário. Fale com o administrador.', 403);
  return ok;
}
function exigirPapel(a: Acesso, ...papeis: Acesso['papel'][]) { if (!papeis.includes(a.papel)) throw new ErroAcesso('Seu usuário não tem permissão para esta ação.', 403); }
function exigirLoja(a: Acesso, loja: unknown) { if (!a.todas && !a.lojas.includes(String(loja ?? ''))) throw new ErroAcesso('Sem acesso a esta loja.', 403); }
const respostaErroAcesso = (e: ErroAcesso, headers: Record<string, string>) => new Response(JSON.stringify({ error: e.message, acesso: e.status === 401 ? 'login' : 'negado' }), { status: e.status, headers: { ...headers, 'Content-Type': 'application/json' } });


// ---------- Utilidades comuns ----------


// As lojas (nome, CNPJ, token) ficam guardadas na tabela lojas_config (ver lojas_config.sql),
// não mais só no secret VAREJONLINE_LOJAS — assim dá pra cadastrar loja nova pelo próprio painel,
// sem precisar mexer no terminal. O secret VAREJONLINE_LOJAS antigo não é mais usado.
async function getLojasTokens(): Promise<Record<string, string>> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("lojas_config")
    .select("nome, token, cnpj")
    .eq("ativo", true);
  if (error) throw new Error(`Erro ao ler lojas_config: ${error.message}`);
  // { loja: chave } — a chave é o token; para lojas que dividem o token (2 unidades), token + nome.
  usarBancoEntidades(getSupabaseAdmin);
  return registrarLojas(data ?? []);
}

function formatDateBR(d: Date): string {
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

// Esconde o token da loja em mensagens de erro (elas chegam ao painel e aos logs).
const semToken = (s: unknown) => String(s).replace(/token=[^&\s)"']+/g, "token=***");

// "AAAA-MM-DD" do painel -> data LOCAL (new Date("2026-11-01") seria meia-noite UTC = dia 31 no Brasil).
function dataDoPainel(s: unknown): Date | null {
  const m = String(s ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}
// Datas da VarejOnline: "DD-MM-AAAA", "DD/MM/AAAA" (com ou sem hora) ou ISO "AAAA-MM-DD".
// (new Date("05-11-2026") no JavaScript vira 11 de MAIO — por isso a leitura é explícita.)
function dataVarejo(s: unknown): Date | null {
  const t = String(s ?? "").trim();
  let m = t.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1]);
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  return null;
}

// A API entrega no máximo ~300 itens por página, mesmo pedindo 1000: avança pelo tamanho real
// e só para em página vazia (antes parava na 1ª página, porque 300 < 1000).
// onPage processa cada página e a descarta, economizando memória.
// Nova tentativa em erro 5xx/429 ou falha de rede (ate 4 vezes), pedindo paginas menores (1000 -> 300 -> 100).
async function paginaVarejo(urlBase: string, token: string, caminho: string): Promise<any> {
  ({ url: urlBase, token } = await prepararChamada(urlBase, token)); // loja que divide o token: token real + entidades=
  const tamanhos = [1000, 300, 100, 100];
  let ultimo = "";
  for (let t = 0; t < tamanhos.length; t++) {
    if (t) await new Promise((ok) => setTimeout(ok, 800 * t + Math.random() * 400));
    let resp: Response;
    try { resp = await fetch(`${urlBase}&quantidade=${tamanhos[t]}&token=${token}`, { signal: AbortSignal.timeout(45000) }); }
    catch (e) { ultimo = `sem resposta (${String((e as Error)?.name ?? e)})`; continue; }
    if (resp.ok) return await resp.json();
    const text = await resp.text().catch(() => "");
    if (resp.status === 401 || resp.status === 403) throw new Error(`VarejOnline recusou o token desta loja (${resp.status}) — atualize o token em Lojas`);
    ultimo = semToken(`Erro ao consultar ${caminho} (${resp.status}): ${text.slice(0, 200)}`);
    if (resp.status !== 429 && resp.status < 500) break;
  }
  throw new Error(ultimo + (/\(5\d\d\)/.test(ultimo) ? " — instabilidade da VarejOnline; tentei 4 vezes" : ""));
}

async function fetchAllPages(url: string, token: string, onPage?: (items: any[]) => void): Promise<any[]> {
  const { filtrar } = await prepararChamada(url, token); // descarta itens de outra unidade do mesmo token
  const results: any[] = [];
  let inicio = 0;
  let ultima = "";
  for (let n = 0; n < 400; n++) {
    const sep = url.includes("?") ? "&" : "?";
    const page = await paginaVarejo(`${url}${sep}inicio=${inicio}`, token, url.split("?")[0]);
    const items = Array.isArray(page) ? page : (page.items ?? page.dados ?? []);
    if (!items.length) break;
    const assinatura = JSON.stringify(items[0]).slice(0, 300);
    if (assinatura === ultima) break; // a API devolveu a mesma página de novo
    ultima = assinatura;
    const daLoja = filtrar(items);
    if (onPage) onPage(daLoja); else results.push(...daLoja);
    inicio += items.length;
  }
  return results;
}

// Lê as saídas (vendas) em janelas de até 30 dias, 4 em paralelo — a paginação é sequencial e lenta
// em períodos longos. Janelas se sobrepõem em 1 dia; vendas repetidas são descartadas pelo id.
// Vendas de um periodo: dias fechados vem do cache (vendas_cache_dias); ontem e hoje, da VarejOnline.
async function buscarSaidas(apiBase: string, token: string, dIni: Date, dFim: Date, onSaida: (s: any) => void, janelaDias = 30, conc = 4) {
  await saidasComCache({ sb: getSupabaseAdmin, buscarPaginas: fetchAllPages, apiBase, token, loja: lojaDaChave(token), dIni, dFim, onSaida, janelaDias, conc });
}
const ehPedidoVenda = (s: any) => !s.cancelado && (!s.tipoSaida || s.tipoSaida === "PEDIDO_VENDA");

// Estoque da UNIDADE: se o token enxerga mais de uma unidade (loja + depósito), usa só a(s) que
// venderam; se a API devolver saldo vazio, tenta de novo informando a unidade.
async function saldosDaUnidade(apiBase: string, token: string, entidadesVenda: Set<string>) {
  const enxuto = (sl: any) => ({ quantidade: sl.quantidade, entidade: sl.entidade ? { id: sl.entidade.id, nome: sl.entidade.nome } : undefined,
    produto: sl.produto ? { id: sl.produto.id, descricao: sl.produto.descricao, codigoSistema: sl.produto.codigoSistema } : undefined });
  let saldos: any[] = [];
  await saldosComCache(fetchAllPages, `${apiBase}/saldos-mercadorias`, token, (pg) => { for (const sl of pg) saldos.push(enxuto(sl)); });
  let consultaComEntidade = false;
  if (!saldos.length && entidadesVenda.size) {
    await saldosComCache(fetchAllPages, `${apiBase}/saldos-mercadorias?entidades=${[...entidadesVenda].join(",")}`, token, (pg) => { for (const sl of pg) saldos.push(enxuto(sl)); });
    consultaComEntidade = true;
  }
  const unidades = new Set(saldos.map((sl) => String(sl.entidade?.id ?? "?")));
  let filtrouUnidade = false;
  if (unidades.size > 1 && [...entidadesVenda].some((e) => unidades.has(e))) {
    saldos = saldos.filter((sl) => entidadesVenda.has(String(sl.entidade?.id)));
    filtrouUnidade = true;
  }
  return { saldos, consultaComEntidade, filtrouUnidade, unidadesNoSaldo: unidades.size };
}

function lojasAlvo(lojasTokens: Record<string, string>, filtro: string[] | null): string[] {
  return filtro && filtro.length ? filtro.filter((n) => lojasTokens[n]) : Object.keys(lojasTokens);
}

// ---------- Módulo: recomendação de compra RECORRENTE ----------

async function moduloRecorrente(apiBase: string, lojasTokens: Record<string, string>, body: any) {
  const diasHistorico = Number(body.diasHistorico ?? 90);
  const diasPeriodoAlvo = Number(body.diasPeriodoAlvo ?? 30);
  const percentCrescimento = Number(body.percentCrescimento ?? 0);
  const diasSeguranca = Number(body.diasSeguranca ?? 7);
  const nomesLojas = lojasAlvo(lojasTokens, body.lojas ?? null);

  const hoje = new Date();
  const inicioHistorico = new Date(hoje);
  inicioHistorico.setDate(inicioHistorico.getDate() - diasHistorico);
  const desde = formatDateBR(inicioHistorico);
  const ate = formatDateBR(hoje);
  const fatorCrescimento = 1 + percentCrescimento / 100;

  const lojasResultado: any[] = [];

  for (const nomeLoja of nomesLojas) {
    const token = lojasTokens[nomeLoja];
    let saidas: any[] = [];
    let saldos: any[] = [];
    try {
      const ents = new Set<string>();
      await buscarSaidas(apiBase, token, inicioHistorico, hoje, (sd) => { if (sd.entidade?.id != null) ents.add(String(sd.entidade.id)); if (ehPedidoVenda(sd)) saidas.push(sd); });
      saldos = (await saldosDaUnidade(apiBase, token, ents)).saldos;
    } catch (e) {
      lojasResultado.push({ nomeLoja, erro: semToken(e), totalProdutosAnalisados: 0, valorTotalEstimadoCompra: 0, recomendacoes: [] });
      continue;
    }

    type Agg = { produtoId: number; descricao: string; codigoSistema: string; qtd: number; valor: number; custo: number };
    const vendaProduto = new Map<string, Agg>();

    for (const saida of saidas) {
      if (saida.cancelado) continue;
      if (saida.tipoSaida && saida.tipoSaida !== "PEDIDO_VENDA") continue;
      for (const item of saida.mercadorias ?? []) {
        const p = item.produto;
        if (!p) continue;
        const key = String(p.id);
        const cur = vendaProduto.get(key) ?? { produtoId: p.id, descricao: p.descricao, codigoSistema: p.codigoSistema, qtd: 0, valor: 0, custo: 0 };
        cur.qtd += Number(item.quantidade ?? 0);
        cur.valor += Number(item.valorTotal ?? 0);
        cur.custo += Number(item.valorCusto ?? 0);
        vendaProduto.set(key, cur);
      }
    }

    const estoqueProduto = new Map<string, number>();
    for (const s of saldos) {
      const id = s.produto?.id;
      if (id == null) continue;
      estoqueProduto.set(String(id), (estoqueProduto.get(String(id)) ?? 0) + Number(s.quantidade ?? 0));
    }

    const linhas = [];
    for (const [key, agg] of vendaProduto) {
      const velocidadeDiaria = agg.qtd / diasHistorico;
      const demandaProjetada = velocidadeDiaria * diasPeriodoAlvo * fatorCrescimento;
      const estoqueSeguranca = velocidadeDiaria * diasSeguranca * fatorCrescimento;
      const estoqueAtual = estoqueProduto.get(key) ?? 0;
      const qtdRecomendada = Math.max(0, Math.ceil(demandaProjetada + estoqueSeguranca - estoqueAtual));
      const custoMedioUnit = agg.qtd > 0 ? agg.custo / agg.qtd : 0;
      linhas.push({
        produtoId: agg.produtoId,
        descricao: agg.descricao,
        codigoSistema: agg.codigoSistema,
        vendaMediaDiaria: Number(velocidadeDiaria.toFixed(2)),
        estoqueAtual,
        demandaProjetadaPeriodo: Number(demandaProjetada.toFixed(1)),
        qtdRecomendadaCompra: qtdRecomendada,
        valorEstimadoCompra: Number((qtdRecomendada * custoMedioUnit).toFixed(2)),
        riscoRuptura: estoqueAtual < demandaProjetada,
      });
    }
    linhas.sort((a, b) => b.qtdRecomendadaCompra - a.qtdRecomendadaCompra);

    lojasResultado.push({
      nomeLoja,
      totalProdutosAnalisados: linhas.length,
      valorTotalEstimadoCompra: Number(linhas.reduce((s, r) => s + r.valorEstimadoCompra, 0).toFixed(2)),
      recomendacoes: linhas,
    });
  }

  return {
    parametros: { diasHistorico, diasPeriodoAlvo, percentCrescimento, diasSeguranca },
    valorTotalEstimadoCompraRede: Number(lojasResultado.reduce((s, l) => s + (l.valorTotalEstimadoCompra ?? 0), 0).toFixed(2)),
    lojas: lojasResultado.sort((a, b) => a.nomeLoja.localeCompare(b.nomeLoja)),
  };
}

// ---------- Módulo: recomendação SAZONAL (mais vendidos por período/ano) ----------

function periodoDoAno(ano: number, mesInicio: number, mesFim: number) {
  const inicio = new Date(ano, mesInicio - 1, 1);
  const fim = new Date(ano, mesFim, 0);
  return { inicio, fim };
}

async function moduloSazonal(apiBase: string, lojasTokens: Record<string, string>, body: any) {
  const anos: number[] = Array.isArray(body.anos) && body.anos.length ? body.anos : [new Date().getFullYear()];
  const mesInicio = Number(body.mesInicio ?? 10);
  const mesFim = Number(body.mesFim ?? 12);
  const topN = Number(body.topN ?? 30);
  // Quando o painel consulta loja a loja, pede um ranking maior para juntar a rede com precisão.
  const topNRede = Math.max(topN, Number(body.topNRede ?? topN));
  const nomesLojas = lojasAlvo(lojasTokens, body.lojas ?? null);

  type AggProduto = { produtoId: number; descricao: string; codigoSistema: string; qtdVendida: number; valorVendido: number };
  const resultadoPorAno: any[] = [];
  const combinadoTodosAnos = new Map<string, AggProduto>();

  for (const ano of anos) {
    const { inicio, fim } = periodoDoAno(ano, mesInicio, mesFim);
    const desde = formatDateBR(inicio);
    const ate = formatDateBR(fim);

    const redeAgg = new Map<string, AggProduto>();
    const porLoja: any[] = [];

    for (const nomeLoja of nomesLojas) {
      const token = lojasTokens[nomeLoja];
      const saidas: any[] = [];
      try {
        await buscarSaidas(apiBase, token, inicio, fim, (sd) => {
          if (!ehPedidoVenda(sd)) return;
          saidas.push({ mercadorias: (sd.mercadorias ?? []).map((it: any) => ({ produto: it.produto ? { id: it.produto.id, descricao: it.produto.descricao, codigoSistema: it.produto.codigoSistema } : null, quantidade: it.quantidade, valorTotal: it.valorTotal })) });
        });
      } catch (e) {
        porLoja.push({ loja: nomeLoja, topProdutos: [], totalUnidades: 0, totalValor: 0, erro: semToken(e) });
        continue;
      }
      const lojaAgg = new Map<string, AggProduto>();
      for (const saida of saidas) {
        if (saida.cancelado) continue;
        if (saida.tipoSaida && saida.tipoSaida !== "PEDIDO_VENDA") continue;
        for (const item of saida.mercadorias ?? []) {
          const p = item.produto;
          if (!p) continue;
          const key = String(p.id);
          const qtd = Number(item.quantidade ?? 0);
          const valor = Number(item.valorTotal ?? 0);
          for (const [map, target] of [[lojaAgg, key], [redeAgg, key], [combinadoTodosAnos, key]] as const) {
            const cur = map.get(target) ?? { produtoId: p.id, descricao: p.descricao, codigoSistema: p.codigoSistema, qtdVendida: 0, valorVendido: 0 };
            cur.qtdVendida += qtd;
            cur.valorVendido += valor;
            map.set(target, cur);
          }
        }
      }
      const listaLoja = Array.from(lojaAgg.values()).sort((a, b) => b.qtdVendida - a.qtdVendida);
      porLoja.push({
        loja: nomeLoja,
        topProdutos: listaLoja.slice(0, topN),
        totalUnidades: listaLoja.reduce((s, p) => s + p.qtdVendida, 0),
        totalValor: Number(listaLoja.reduce((s, p) => s + p.valorVendido, 0).toFixed(2)),
      });
    }

    const rankingRede = Array.from(redeAgg.values()).sort((a, b) => b.qtdVendida - a.qtdVendida).slice(0, topNRede);
    resultadoPorAno.push({
      ano,
      periodo: { desde, ate },
      topProdutosRede: rankingRede,
      totalUnidadesRede: Array.from(redeAgg.values()).reduce((s, p) => s + p.qtdVendida, 0),
      totalValorRede: Number(Array.from(redeAgg.values()).reduce((s, p) => s + p.valorVendido, 0).toFixed(2)),
      porLoja: porLoja.sort((a, b) => a.loja.localeCompare(b.loja)),
    });
  }

  const rankingCombinado = Array.from(combinadoTodosAnos.values()).sort((a, b) => b.qtdVendida - a.qtdVendida).slice(0, topNRede);

  return {
    parametros: { anos, mesInicio, mesFim, topN },
    porAno: resultadoPorAno,
    topProdutosCombinadoTodosAnos: rankingCombinado,
  };
}

// ---------- Módulo: alertas de ESTOQUE (baixo / muito alto, por dias de cobertura) ----------

async function moduloEstoque(apiBase: string, lojasTokens: Record<string, string>, body: any) {
  const diasHistorico = Number(body.diasHistorico ?? 90);
  const limiteBaixoDias = Number(body.limiteBaixoDias ?? 7);
  const limiteAltoDias = Number(body.limiteAltoDias ?? 90);
  const nomesLojas = lojasAlvo(lojasTokens, body.lojas ?? null);

  const hoje = new Date();
  const inicioHistorico = new Date(hoje);
  inicioHistorico.setDate(inicioHistorico.getDate() - diasHistorico);

  const lojasResultado: any[] = [];

  for (const nomeLoja of nomesLojas) {
    const token = lojasTokens[nomeLoja];
    const vendaProduto = new Map<string, { produtoId: number; descricao: string; codigoSistema: string; qtd: number }>();
    const entidadesVenda = new Set<string>();
    let saldos: any[] = [];
    let diagEstoque: any = null;
    try {
      await buscarSaidas(apiBase, token, inicioHistorico, hoje, (saida) => {
        if (saida.entidade?.id != null) entidadesVenda.add(String(saida.entidade.id));
        if (!ehPedidoVenda(saida)) return;
        for (const item of saida.mercadorias ?? []) {
          const p = item.produto;
          if (!p) continue;
          const key = String(p.id);
          const cur = vendaProduto.get(key) ?? { produtoId: p.id, descricao: p.descricao, codigoSistema: p.codigoSistema, qtd: 0 };
          cur.qtd += Number(item.quantidade ?? 0);
          vendaProduto.set(key, cur);
        }
      });
      const u = await saldosDaUnidade(apiBase, token, entidadesVenda);
      saldos = u.saldos;
      diagEstoque = { linhasSaldo: saldos.length, consultaComEntidade: u.consultaComEntidade, filtrouUnidade: u.filtrouUnidade, unidadesNoSaldo: u.unidadesNoSaldo };
    } catch (e) {
      lojasResultado.push({ nomeLoja, erro: semToken(e), alertasBaixo: [], alertasAlto: [], semMovimento: [] });
      continue;
    }

    const estoqueProduto = new Map<string, { produtoId: number; descricao: string; codigoSistema: string; estoque: number }>();
    for (const s of saldos) {
      const p = s.produto;
      if (!p?.id) continue;
      const key = String(p.id);
      const cur = estoqueProduto.get(key) ?? { produtoId: p.id, descricao: p.descricao, codigoSistema: p.codigoSistema, estoque: 0 };
      cur.estoque += Number(s.quantidade ?? 0);
      estoqueProduto.set(key, cur);
    }

    const alertasBaixo: any[] = [];
    const alertasAlto: any[] = [];
    const semMovimento: any[] = [];

    // Produtos com estoque atual, cruzando com velocidade de venda (0 se não vendeu no período)
    for (const [key, est] of estoqueProduto) {
      const venda = vendaProduto.get(key);
      const velocidadeDiaria = venda ? venda.qtd / diasHistorico : 0;

      if (velocidadeDiaria === 0) {
        if (est.estoque > 0) {
          semMovimento.push({ produtoId: est.produtoId, descricao: est.descricao, codigoSistema: est.codigoSistema, estoqueAtual: est.estoque });
        }
        continue;
      }

      const diasCobertura = est.estoque / velocidadeDiaria;
      const linha = {
        produtoId: est.produtoId,
        descricao: est.descricao,
        codigoSistema: est.codigoSistema,
        estoqueAtual: est.estoque,
        vendaMediaDiaria: Number(velocidadeDiaria.toFixed(2)),
        diasCobertura: Number(diasCobertura.toFixed(1)),
      };
      if (diasCobertura < limiteBaixoDias) alertasBaixo.push(linha);
      else if (diasCobertura > limiteAltoDias) alertasAlto.push(linha);
    }

    alertasBaixo.sort((a, b) => a.diasCobertura - b.diasCobertura);
    alertasAlto.sort((a, b) => b.diasCobertura - a.diasCobertura);
    semMovimento.sort((a, b) => b.estoqueAtual - a.estoqueAtual);

    lojasResultado.push({
      nomeLoja,
      totalAlertasBaixo: alertasBaixo.length,
      totalAlertasAlto: alertasAlto.length,
      totalSemMovimento: semMovimento.length,
      diagEstoque,
      alertasBaixo,
      alertasAlto,
      semMovimento,
    });
  }

  return {
    parametros: { diasHistorico, limiteBaixoDias, limiteAltoDias },
    lojas: lojasResultado.sort((a, b) => a.nomeLoja.localeCompare(b.nomeLoja)),
  };
}

// ---------- Módulo: FINANCEIRO / DRE por competência ----------
//
// DRE por competência, por loja e para a rede toda:
//   Receita Bruta de Vendas   -> soma de /saidas (PEDIDO_VENDA) no período, por data da saída
//   (-) Devoluções            -> soma de /devolucoes no mesmo período (se o endpoint responder;
//                                se falhar, a linha aparece zerada e sinalizada, não trava o DRE)
//   = Receita Líquida
//   (-) CMV                   -> soma de valorCusto das mesmas /saidas
//   = Lucro Bruto
//   (-) Despesas Operacionais -> /contas-pagar do período, agrupadas pela categoria/plano de
//                                contas de cada conta (campo lido com fallback — ver abaixo)
//   = Resultado Operacional
//
// ATENÇÃO nos nomes de campo: confirmado via teste real contra a API que não existe um campo
// "categoria" — a classificação da despesa vem da conta contábil de débito
// (`contaContabilDebito`, ex: "13901 - EMPRESTIMO", ou `classificacoesContabeis[0].contaContabil`
// quando a conta é rateada entre mais de uma classificação). O código extrai só a parte depois do
// código numérico (ex: "EMPRESTIMO"), já que o número é um ID interno do plano de contas, não o
// nome da categoria.
//
// Data de competência: confirmado via teste real que `dataEmissao` é a data do documento/contrato
// original (ex: um empréstimo emitido em 2023 com parcelas até anos depois) — usar essa data faria
// a parcela nunca aparecer no mês em que ela realmente pesa no caixa/resultado. `dataVencimento` é
// a data de cada parcela individual, e é o que usamos como competência de cada lançamento.

function camposCategoria(conta: any): string {
  const bruto =
    conta.classificacoesContabeis?.[0]?.contaContabil ||
    conta.contaContabilDebito ||
    conta.historico ||
    null;
  if (!bruto) return "Sem categoria";
  // Remove um prefixo numérico de código de conta contábil, tipo "13901 - EMPRESTIMO" -> "EMPRESTIMO".
  const semCodigo = String(bruto).replace(/^\s*\d+\s*-\s*/, "").trim();
  return semCodigo || "Sem categoria";
}

function dataCompetenciaConta(conta: any): { data: string | null; campoUsado: string } {
  if (conta.dataVencimento) return { data: conta.dataVencimento, campoUsado: "dataVencimento" };
  if (conta.dataCompetencia) return { data: conta.dataCompetencia, campoUsado: "dataCompetencia" };
  if (conta.dataEmissao) return { data: conta.dataEmissao, campoUsado: "dataEmissao (fallback — pode ser a data do documento original, não da parcela)" };
  return { data: null, campoUsado: "nenhum campo de data encontrado" };
}

async function moduloFinanceiro(apiBase: string, lojasTokens: Record<string, string>, body: any) {
  // Período do DRE: por padrão, o mês corrente inteiro.
  const hoje = new Date();
  const inicioPeriodo = dataDoPainel(body.desde) ?? new Date(hoje.getFullYear(), hoje.getMonth(), 1);
  const fimPeriodo = dataDoPainel(body.ate) ?? new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0);
  const desde = formatDateBR(inicioPeriodo);
  const ate = formatDateBR(fimPeriodo);
  // Contas a pagar: busca 6 meses antes para pegar parcelas emitidas antes e que vencem no período;
  // o filtro final é pela data de vencimento de cada parcela.
  const inicioContas = new Date(inicioPeriodo); inicioContas.setMonth(inicioContas.getMonth() - 6);
  const inicioMs = inicioPeriodo.getTime();
  const fimMs = new Date(fimPeriodo.getFullYear(), fimPeriodo.getMonth(), fimPeriodo.getDate(), 23, 59, 59).getTime();

  const nomesLojas = lojasAlvo(lojasTokens, body.lojas ?? null);

  const lojasResultado: any[] = [];
  const bandeirasRede = new Map<string, { bandeira: string; quantidade: number; valor: number }>();
  const categoriasRede = new Map<string, number>();

  for (const nomeLoja of nomesLojas) {
    const token = lojasTokens[nomeLoja];
    let devolucoes: any[] = [];
    let contasPagar: any[] = [];
    let negociacoesCartao: any[] = [];
    const avisos: string[] = [];

    // Receita bruta e CMV, a partir das saídas (competência = data da própria venda).
    let receitaBruta = 0;
    let descontos = 0; // valorTotal do item já vem líquido (ver comValorLiquido); a diferença para valorBruto é o desconto
    let receitaForaDaMeta = 0; // vendedores fora da meta (ex.: atacado) — ver _shared/fora_da_meta.ts
    let cmv = 0;
    const fm = await idsForaDaMeta(getSupabaseAdmin, nomeLoja, () => fetchAllPages(`${apiBase}/representantes`, token));
    const outrasSaidas = new Map<string, number>(); // saídas não contadas como venda, por tipo
    try {
      await buscarSaidas(apiBase, token, inicioPeriodo, fimPeriodo, (saida) => {
        if (saida.cancelado) return;
        if (saida.tipoSaida && saida.tipoSaida !== "PEDIDO_VENDA") {
          const v = (saida.mercadorias ?? []).reduce((t: number, it: any) => t + Number(it.valorTotal ?? 0), 0);
          if (v) outrasSaidas.set(saida.tipoSaida, (outrasSaidas.get(saida.tipoSaida) ?? 0) + v);
          return;
        }
        receitaForaDaMeta += valorForaDaMeta(saida, fm.ids);
        for (const item of saida.mercadorias ?? []) {
          const liq = Number(item.valorTotal ?? 0), bru = Number(item.valorBruto ?? liq);
          receitaBruta += bru; descontos += bru - liq;
          cmv += Number(item.valorCusto ?? 0);
        }
      });
    } catch (e) {
      lojasResultado.push({ nomeLoja, erro: semToken(e) });
      continue;
    }
    for (const [tipo, v] of outrasSaidas) {
      if (/VENDA/i.test(tipo) && !/DEVOLU/i.test(tipo)) avisos.push(`R$ ${v.toFixed(2)} em saídas do tipo ${tipo} não entraram na receita (só PEDIDO_VENDA é contado).`);
    }
    try {
      devolucoes = await fetchAllPages(`${apiBase}/devolucoes?desde=${desde}&ate=${ate}`, token);
    } catch {
      avisos.push("Não foi possível consultar /devolucoes neste período — receita bruta pode estar sem o abatimento de devoluções.");
    }
    try {
      contasPagar = await fetchAllPages(`${apiBase}/contas-pagar?desde=${formatDateBR(inicioContas)}&ate=${ate}`, token);
    } catch {
      avisos.push("Não foi possível consultar /contas-pagar — despesas operacionais ficaram zeradas.");
    }
    try {
      negociacoesCartao = await fetchAllPages(`${apiBase}/negociacoes-cartao?desde=${desde}&ate=${ate}`, token);
    } catch {
      avisos.push("Não foi possível consultar /negociacoes-cartao — bandeiras ficaram zeradas.");
    }

    let totalDevolucoes = 0;
    for (const dev of devolucoes) {
      totalDevolucoes += Number(dev.valor ?? dev.valorTotal ?? 0);
    }

    const receitaLiquida = receitaBruta - descontos - totalDevolucoes;
    const lucroBruto = receitaLiquida - cmv;

    // Despesas operacionais, agrupadas por categoria — filtradas pela data de competência da
    // própria conta (não a janela de vencimento), já que /contas-pagar não tem filtro nativo
    // conhecido por competência: buscamos uma janela um pouco mais ampla e filtramos aqui.
    let camposDataAmostra = "";
    let semDataLegivel = 0;
    const despesasPorCategoria = new Map<string, number>();
    for (const conta of contasPagar) {
      if (conta.cancelado) continue;
      const { data, campoUsado } = dataCompetenciaConta(conta);
      if (!camposDataAmostra) camposDataAmostra = campoUsado;
      if (data) {
        const d = dataVarejo(data);
        if (!d) semDataLegivel++;
        else if (d.getTime() < inicioMs || d.getTime() > fimMs) continue; // fora do período pedido
      }
      const categoria = camposCategoria(conta);
      const valor = Number(conta.valor ?? conta.valorTotal ?? 0);
      despesasPorCategoria.set(categoria, (despesasPorCategoria.get(categoria) ?? 0) + valor);
      categoriasRede.set(categoria, (categoriasRede.get(categoria) ?? 0) + valor);
    }

    if (semDataLegivel) avisos.push(`${semDataLegivel} conta(s) a pagar com data em formato não reconhecido entraram no período sem filtro.`);
    const listaDespesas = Array.from(despesasPorCategoria.entries())
      .map(([categoria, valor]) => ({ categoria, valor: Number(valor.toFixed(2)) }))
      .sort((a, b) => b.valor - a.valor);
    const totalDespesasOperacionais = Number(listaDespesas.reduce((s, d) => s + d.valor, 0).toFixed(2));
    const resultadoOperacional = Number((lucroBruto - totalDespesasOperacionais).toFixed(2));

    // Bandeiras de cartão no período (informativo, não entra no cálculo do DRE em si).
    const bandeirasLoja = new Map<string, { bandeira: string; quantidade: number; valor: number }>();
    for (const neg of negociacoesCartao) {
      const bandeira = neg.bandeira || neg.cartaoBandeira || "NAO_INFORMADA";
      const valor = Number(neg.valor ?? neg.valorLiquido ?? neg.valorBruto ?? 0);
      const curLoja = bandeirasLoja.get(bandeira) ?? { bandeira, quantidade: 0, valor: 0 };
      curLoja.quantidade += 1;
      curLoja.valor += valor;
      bandeirasLoja.set(bandeira, curLoja);
      const curRede = bandeirasRede.get(bandeira) ?? { bandeira, quantidade: 0, valor: 0 };
      curRede.quantidade += 1;
      curRede.valor += valor;
      bandeirasRede.set(bandeira, curRede);
    }

    const totalBandeirasLoja = Array.from(bandeirasLoja.values()).reduce((s, b) => s + b.valor, 0);
    const porBandeiraLojaComPercent = Array.from(bandeirasLoja.values())
      .map((b) => ({ ...b, valor: Number(b.valor.toFixed(2)), percentual: totalBandeirasLoja ? Number(((b.valor / totalBandeirasLoja) * 100).toFixed(1)) : 0 }))
      .sort((a, b) => b.percentual - a.percentual);

    lojasResultado.push({
      nomeLoja,
      avisos,
      campoDataUsadoDespesas: camposDataAmostra || "sem contas a pagar no período",
      dre: {
        receitaBruta: Number(receitaBruta.toFixed(2)),
        receitaForaDaMeta: Number(receitaForaDaMeta.toFixed(2)), vendedoresForaDaMeta: fm.nomes,
        descontos: Number(descontos.toFixed(2)), receitaFaturada: Number((receitaBruta - descontos).toFixed(2)),
        devolucoes: Number(totalDevolucoes.toFixed(2)),
        receitaLiquida: Number(receitaLiquida.toFixed(2)),
        cmv: Number(cmv.toFixed(2)),
        lucroBruto: Number(lucroBruto.toFixed(2)),
        despesasPorCategoria: listaDespesas,
        totalDespesasOperacionais,
        resultadoOperacional,
        margemBrutaPercent: receitaLiquida ? Number(((lucroBruto / receitaLiquida) * 100).toFixed(1)) : 0,
        margemOperacionalPercent: receitaLiquida ? Number(((resultadoOperacional / receitaLiquida) * 100).toFixed(1)) : 0,
      },
      porBandeira: porBandeiraLojaComPercent,
    });
  }

  const somaValida = (campo: string) =>
    Number(lojasResultado.reduce((s, l) => s + (l.dre?.[campo] ?? 0), 0).toFixed(2));

  const totalBandeirasRede = Array.from(bandeirasRede.values()).reduce((s, b) => s + b.valor, 0);
  const porBandeiraRedeComPercent = Array.from(bandeirasRede.values())
    .map((b) => ({ ...b, valor: Number(b.valor.toFixed(2)), percentual: totalBandeirasRede ? Number(((b.valor / totalBandeirasRede) * 100).toFixed(1)) : 0 }))
    .sort((a, b) => b.percentual - a.percentual);

  return {
    parametros: { periodo: { desde, ate } },
    lojas: lojasResultado.sort((a, b) => a.nomeLoja.localeCompare(b.nomeLoja)),
    redeConsolidado: {
      receitaBruta: somaValida("receitaBruta"),
      receitaForaDaMeta: somaValida("receitaForaDaMeta"),
      descontos: somaValida("descontos"), receitaFaturada: somaValida("receitaFaturada"),
      devolucoes: somaValida("devolucoes"),
      receitaLiquida: somaValida("receitaLiquida"),
      cmv: somaValida("cmv"),
      lucroBruto: somaValida("lucroBruto"),
      totalDespesasOperacionais: somaValida("totalDespesasOperacionais"),
      resultadoOperacional: somaValida("resultadoOperacional"),
      margemBrutaPercent: somaValida("receitaLiquida") ? Number(((somaValida("lucroBruto") / somaValida("receitaLiquida")) * 100).toFixed(1)) : 0,
      margemOperacionalPercent: somaValida("receitaLiquida") ? Number(((somaValida("resultadoOperacional") / somaValida("receitaLiquida")) * 100).toFixed(1)) : 0,
      despesasPorCategoria: Array.from(categoriasRede.entries())
        .map(([categoria, valor]) => ({ categoria, valor: Number(valor.toFixed(2)) }))
        .sort((a, b) => b.valor - a.valor),
    },
    porBandeiraRede: porBandeiraRedeComPercent,
  };
}

// ---------- Módulo: METAS de faturamento (salvar / listar) ----------
//
// Guarda a meta de faturamento de cada loja, por mês/ano, na tabela metas_faturamento
// (ver metas_faturamento.sql neste pacote — precisa rodar uma vez no SQL Editor do Supabase).

async function moduloMetas(body: any) {
  const supabase = getSupabaseAdmin();
  const acao = String(body.acao ?? "listar");

  if (acao === "salvar") {
    const loja = String(body.loja ?? "");
    const ano = Number(body.ano);
    const mes = Number(body.mes);
    const meta = Number(body.meta);
    if (!loja || !ano || !mes || Number.isNaN(meta)) {
      throw new Error("Para salvar uma meta, informe loja, ano, mes e meta.");
    }
    const linha: any = { loja, ano, mes, meta, atualizado_em: new Date().toISOString() };
    // "considerar domingo" na meta do dia (padrão: segunda a sábado)
    if (body.considerarDomingo !== undefined) linha.considerar_domingo = !!body.considerarDomingo;
    let { error } = await supabase.from("metas_faturamento").upsert(linha, { onConflict: "loja,ano,mes" });
    if (error && linha.considerar_domingo !== undefined && /considerar_domingo/.test(error.message)) {
      delete linha.considerar_domingo; // coluna ainda não criada no banco: salva só a meta
      ({ error } = await supabase.from("metas_faturamento").upsert(linha, { onConflict: "loja,ano,mes" }));
      if (!error) return { ok: true, avisoDomingo: "Meta salva. Para guardar a opção de domingo, rode o SQL da coluna considerar_domingo no Supabase." };
    }
    if (error) throw new Error(`Erro ao salvar meta: ${error.message}`);
    // a meta mudou: o Início guardado fica velho — apaga para recalcular na próxima abertura
    try { await supabase.from("painel_cache").delete().eq("chave", "rede"); } catch (_) { /* sem a tabela */ }
    return { ok: true };
  }

  // várias lojas de uma vez (tela Metas da rede): [{ loja, meta, considerarDomingo? }] para o mesmo ano/mês
  if (acao === "salvarVarias") {
    const ano = Number(body.ano), mes = Number(body.mes);
    const itens = Array.isArray(body.metas) ? body.metas : [];
    if (!ano || !mes || mes < 1 || mes > 12) throw new Error("Informe ano e mês.");
    if (!itens.length || itens.length > 300) throw new Error("Lista de metas vazia ou grande demais.");
    const agora = new Date().toISOString();
    const linhas = itens.map((m: any) => {
      const meta = Number(m.meta);
      if (!m.loja || !Number.isFinite(meta) || meta < 0) throw new Error(`Meta inválida para ${m.loja ?? "loja sem nome"}.`);
      const l: any = { loja: String(m.loja), ano, mes, meta: Math.round(meta * 100) / 100, atualizado_em: agora };
      if (m.considerarDomingo !== undefined) l.considerar_domingo = !!m.considerarDomingo;
      return l;
    });
    let { error } = await supabase.from("metas_faturamento").upsert(linhas, { onConflict: "loja,ano,mes" });
    if (error && /considerar_domingo/.test(error.message)) {
      ({ error } = await supabase.from("metas_faturamento").upsert(linhas.map((l: any) => { const { considerar_domingo, ...r } = l; return r; }), { onConflict: "loja,ano,mes" }));
    }
    if (error) throw new Error(`Erro ao salvar metas: ${error.message}`);
    try { await supabase.from("painel_cache").delete().eq("chave", "rede"); } catch (_) { /* sem a tabela */ }
    return { ok: true, salvas: linhas.length };
  }

  // acao === "listar"
  const ano = body.ano ? Number(body.ano) : null;
  const mes = body.mes ? Number(body.mes) : null;
  const consultar = (campos: string) => { let q = supabase.from("metas_faturamento").select(campos); if (ano) q = q.eq("ano", ano); if (mes) q = q.eq("mes", mes); return q; };
  let { data, error } = await consultar("loja, ano, mes, meta, considerar_domingo");
  if (error) ({ data, error } = await consultar("loja, ano, mes, meta")); // sem a coluna nova
  if (error) throw new Error(`Erro ao listar metas: ${error.message}`);
  return { metas: data ?? [] };
}

// ---------- Módulo: BENCHMARK entre lojas (padrão de consumo normalizado) ----------
//
// Compara lojas de cidades distintas de forma justa: em vez de faturamento bruto (que sempre
// favorece cidade grande + loja antiga), calcula receita por habitante e por dia de loja aberta,
// e agrupa lojas com perfil parecido nessas métricas normalizadas.
//
// Depende da tabela perfil_lojas (ver perfil_lojas.sql) com cidade + população por loja. A data
// de abertura é estimada automaticamente na primeira vez que essa loja passa pelo benchmark
// (busca a venda mais antiga que a API devolver) e fica salva pra não repetir a busca depois —
// é uma aproximação: se a loja vendeu antes de integrar com a VarejOnline, a data real de
// abertura pode ser mais antiga do que essa estimativa.

async function moduloBenchmark(apiBase: string, lojasTokens: Record<string, string>, body: any) {
  const diasJanela = Number(body.diasJanela ?? 365);
  const nomesLojas = lojasAlvo(lojasTokens, body.lojas ?? null);

  const supabase = getSupabaseAdmin();
  const { data: perfis, error } = await supabase
    .from("perfil_lojas")
    .select("loja, cidade, populacao, data_abertura_est");
  if (error) throw new Error(`Erro ao ler perfil_lojas: ${error.message}`);
  const perfilPorLoja = new Map((perfis ?? []).map((p: any) => [p.loja, p]));
  // Cidades com mais de uma loja ativa (ex.: Brasília, Goiânia, Ribeirão): a população é dividida entre as unidades,
  // senão cada unidade aparece com metade da receita por habitante que realmente tem.
  const normCidade = (c: unknown) => String(c ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s*[-\/]\s*[A-Z]{2}$/, "").trim();
  const lojasPorCidade = new Map<string, number>();
  for (const p of perfis ?? []) {
    if (!lojasTokens[(p as any).loja] || !(p as any).populacao) continue;
    const c = normCidade((p as any).cidade); if (c) lojasPorCidade.set(c, (lojasPorCidade.get(c) ?? 0) + 1);
  }

  const hoje = new Date();
  const inicioJanela = new Date(hoje);
  inicioJanela.setDate(inicioJanela.getDate() - diasJanela);
  const desde = formatDateBR(inicioJanela);
  const ate = formatDateBR(hoje);

  const NOMES_MES = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

  // Processa uma loja por vez (função isolada) pra poder rodar várias em paralelo — sequencial
  // uma a uma (26+ lojas x 1 ano de histórico) estourava o tempo limite da Edge Function (erro 546).
  async function processarLoja(nomeLoja: string): Promise<any> {
    const perfil: any = perfilPorLoja.get(nomeLoja);
    if (!perfil || !perfil.populacao) {
      return { nomeLoja, semPerfil: true };
    }
    const token = lojasTokens[nomeLoja];

    let dataAberturaIso: string | null = perfil.data_abertura_est ?? null;
    if (!dataAberturaIso) {
      try {
        // Só a 1ª venda (uma página de 1 item) — antes percorria TODO o histórico desde 2015.
        const pc = await prepararChamada(`${apiBase}/saidas?desde=01-01-2015&ate=${ate}&inicio=0`, token);
        const r = await fetch(`${pc.url}&quantidade=1&token=${pc.token}`);
        const j: any = r.ok ? await r.json() : [];
        const primeiraPagina = Array.isArray(j) ? j : (j.items ?? j.dados ?? []);
        if (primeiraPagina.length && primeiraPagina[0].data) {
          const dataBR = String(primeiraPagina[0].data).split(" ")[0]; // "DD-MM-AAAA"
          const [dd, mm, yyyy] = dataBR.split("-");
          dataAberturaIso = `${yyyy}-${mm}-${dd}`;
          await supabase.from("perfil_lojas").update({ data_abertura_est: dataAberturaIso }).eq("loja", nomeLoja);
        }
      } catch { /* segue sem data de abertura se a consulta falhar */ }
    }

    let saldos: any[] = [];
    let primeiraVendaJanela: Date | null = null;
    let receitaBruta = 0;
    let qtdVendidaTotal = 0;
    const receitaPorProduto = new Map<string, number>();
    const receitaPorMes = new Array(12).fill(0); // índice = mês civil (0 = janeiro)
    const entidadesVenda = new Set<string>();
    const somarSaida = (saida: any) => {
      if (saida.entidade?.id != null) entidadesVenda.add(String(saida.entidade.id));
      if (!ehPedidoVenda(saida)) return;

      // Bucket por mês civil da própria venda (não por "dias atrás"), pra achar o mês de pico real.
      let mesIdx: number | null = null;
      const dataSaida = dataVarejo(saida.data);
      if (dataSaida) { mesIdx = dataSaida.getMonth(); if (!primeiraVendaJanela || dataSaida < primeiraVendaJanela) primeiraVendaJanela = dataSaida; }

      for (const item of saida.mercadorias ?? []) {
        const valor = Number(item.valorTotal ?? 0);
        receitaBruta += valor;
        qtdVendidaTotal += Number(item.quantidade ?? 0);
        if (mesIdx != null) receitaPorMes[mesIdx] += valor;

        const chaveProduto = String(item.produto?.id ?? item.idProduto ?? "?");
        receitaPorProduto.set(chaveProduto, (receitaPorProduto.get(chaveProduto) ?? 0) + valor);
      }
    };
    try {
      await buscarSaidas(apiBase, token, inicioJanela, hoje, somarSaida);
      saldos = (await saldosDaUnidade(apiBase, token, entidadesVenda)).saldos;
    } catch (e) {
      return { nomeLoja, erro: semToken(e) };
    }

    // Giro de estoque: unidades vendidas no período ÷ unidades em estoque atual.
    const estoqueAtualQtd = saldos.reduce((s, item) => s + Number(item.quantidade ?? 0), 0);
    const giroEstoque = estoqueAtualQtd > 0 ? Number((qtdVendidaTotal / estoqueAtualQtd).toFixed(2)) : null;

    // Concentração de mix: % da receita que vem dos 10 produtos mais vendidos.
    const top10Valor = Array.from(receitaPorProduto.values()).sort((a, b) => b - a).slice(0, 10).reduce((s, v) => s + v, 0);
    const concentracaoTop10Percent = receitaBruta > 0 ? Number(((top10Valor / receitaBruta) * 100).toFixed(1)) : null;

    // Sazonalidade: mês com maior receita nos últimos 12 meses civis, e o quanto ele se destaca da média.
    const mediaMovel = receitaPorMes.reduce((s, v) => s + v, 0) / 12;
    const picoValor = Math.max(...receitaPorMes);
    const mesPicoIdx = receitaPorMes.indexOf(picoValor);
    const mesPicoNome = mediaMovel > 0 ? NOMES_MES[mesPicoIdx] : null;
    const trimestrePico = mediaMovel > 0 ? Math.floor(mesPicoIdx / 3) : null; // 0=Jan-Mar, 1=Abr-Jun, 2=Jul-Set, 3=Out-Dez
    const intensidadeSazonalPercent = mediaMovel > 0 ? Number((((picoValor - mediaMovel) / mediaMovel) * 100).toFixed(1)) : null;

    const pv0 = primeiraVendaJanela as Date | null;
    const anoCompleto = !!pv0 && diasJanela >= 330 && (hoje.getTime() - pv0.getTime()) / 86400000 >= 330;
    let mesBaixaNome: string | null = null, intensidadeBaixaPercent: number | null = null, indicePorMes: number[] | null = null;
    if (mediaMovel > 0 && anoCompleto) {
      const baixaValor = Math.min(...receitaPorMes);
      mesBaixaNome = NOMES_MES[receitaPorMes.indexOf(baixaValor)];
      intensidadeBaixaPercent = Number((((mediaMovel - baixaValor) / mediaMovel) * 100).toFixed(1));
      indicePorMes = receitaPorMes.map((v) => Math.round((v / mediaMovel) * 100)); // 100 = mês médio
    }

    const diasAbertura = dataAberturaIso
      ? Math.max(1, Math.round((hoje.getTime() - new Date(dataAberturaIso).getTime()) / 86400000))
      : null;
    // Dias que a receita cobre: a janela inteira, ou desde a 1ª venda dentro dela (loja aberta há menos tempo).
    const pv = primeiraVendaJanela as Date | null;
    const diasComVenda = pv
      ? Math.max(1, Math.min(diasJanela, Math.round((hoje.getTime() - pv.getTime()) / 86400000) + 1))
      : diasJanela;
    const lojasNaCidade = lojasPorCidade.get(normCidade(perfil.cidade)) ?? 1;
    const populacaoAtendida = Math.max(1, Math.round(perfil.populacao / lojasNaCidade));
    // Receita por habitante em 12 meses: loja com menos de 1 ano de vendas é projetada para 12 meses,
    // para não ficar para trás só por ser nova.
    const receitaAnual = receitaBruta * (365 / diasComVenda);
    const receitaPorHabitante = Number((receitaAnual / populacaoAtendida).toFixed(4));
    const receitaPorHabitantePorDiaAberto = Number((receitaBruta / populacaoAtendida / diasComVenda).toFixed(6));

    return {
      nomeLoja,
      cidade: perfil.cidade,
      populacao: perfil.populacao,
      lojasNaCidade,
      populacaoAtendida,
      diasComVenda,
      projetadoAno: diasComVenda < diasJanela * 0.95,
      receitaAnual: Number(receitaAnual.toFixed(2)),
      dataAberturaEstimada: dataAberturaIso,
      diasAbertura,
      receitaBruta: Number(receitaBruta.toFixed(2)),
      receitaPorHabitante,
      receitaPorHabitantePorDiaAberto,
      giroEstoque,
      concentracaoTop10Percent,
      mesPicoNome,
      trimestrePico,
      intensidadeSazonalPercent,
      mesBaixaNome,
      intensidadeBaixaPercent,
      indicePorMes,
    };
  }

  // Roda em lotes de 6 lojas em paralelo (em vez de todas de uma vez, pra não sobrecarregar a
  // API da VarejOnline com dezenas de chamadas simultâneas).
  const TAMANHO_LOTE = 6;
  const resultados: any[] = [];
  for (let i = 0; i < nomesLojas.length; i += TAMANHO_LOTE) {
    const lote = nomesLojas.slice(i, i + TAMANHO_LOTE);
    const resultadosLote = await Promise.all(lote.map((nome) => processarLoja(nome)));
    resultados.push(...resultadosLote);
  }
  // Modo loja a loja: devolve só as métricas; o painel junta todas e chama a ação "agrupar".
  if (body.modo === "loja") return { parametros: { diasJanela, periodo: { desde, ate } }, lojas: resultados };
  return agruparBenchmark(resultados, { diasJanela, periodo: { desde, ate } });
}

// Faixas (consumo, maturidade, giro, sazonalidade) e grupos de lojas parecidas — precisa de TODAS as lojas.
function agruparBenchmark(resultados: any[], parametros: any) {
  const validos = resultados.filter((r) => !r.semPerfil && !r.erro && r.receitaPorHabitante != null);
  const valores = validos.map((r) => r.receitaPorHabitante).sort((a, b) => a - b);
  const valoresGiro = validos.filter((r) => r.giroEstoque != null).map((r) => r.giroEstoque).sort((a, b) => a - b);

  function faixaConsumoDe(valor: number): string {
    if (!valores.length) return "sem_dado";
    const p33 = valores[Math.floor(valores.length * 0.33)];
    const p66 = valores[Math.floor(valores.length * 0.66)];
    if (valor <= p33) return "baixo";
    if (valor <= p66) return "médio";
    return "alto";
  }
  function faixaMaturidadeDe(dias: number | null): string {
    if (dias == null) return "sem_dado";
    const anos = dias / 365;
    if (anos < 2) return "nova (<2 anos)";
    if (anos < 5) return "em maturação (2-5 anos)";
    return "consolidada (5+ anos)";
  }
  function faixaGiroDe(valor: number | null): string {
    if (valor == null || !valoresGiro.length) return "sem_dado";
    const p33 = valoresGiro[Math.floor(valoresGiro.length * 0.33)];
    const p66 = valoresGiro[Math.floor(valoresGiro.length * 0.66)];
    if (valor <= p33) return "giro baixo";
    if (valor <= p66) return "giro médio";
    return "giro alto";
  }
  function faixaSazonalidadeDe(intensidade: number | null): string {
    if (intensidade == null) return "sem_dado";
    if (intensidade < 30) return "baixa (venda estável no ano)";
    if (intensidade < 70) return "média";
    return "alta (bem concentrada em poucos meses)";
  }
  const NOMES_TRIMESTRE = ["Jan-Mar", "Abr-Jun", "Jul-Set", "Out-Dez"];
  const PORTES: [number, string][] = [[100_000, "até 100 mil habitantes"], [300_000, "100 a 300 mil"], [1_000_000, "300 mil a 1 milhão"], [Infinity, "mais de 1 milhão"]];
  const porteDe = (pop: number | null) => { const n = Number(pop ?? 0); return n > 0 ? (PORTES.find(([lim]) => n <= lim) ?? PORTES[3])[1] : "sem_dado"; };
  const medianaRede = valores.length ? (valores.length % 2 ? valores[(valores.length - 1) / 2] : (valores[valores.length / 2 - 1] + valores[valores.length / 2]) / 2) : 0;

  for (const r of validos) {
    r.faixaConsumo = faixaConsumoDe(r.receitaPorHabitante);
    r.faixaMaturidade = faixaMaturidadeDe(r.diasAbertura);
    r.grupoPadrao = `${r.faixaConsumo} · ${r.faixaMaturidade}`;
    r.faixaGiro = faixaGiroDe(r.giroEstoque);
    r.faixaSazonalidade = faixaSazonalidadeDe(r.intensidadeSazonalPercent);
    r.trimestrePicoNome = r.trimestrePico != null ? NOMES_TRIMESTRE[r.trimestrePico] : null;
    r.grupoSazonal = r.trimestrePicoNome ? `${r.trimestrePicoNome} · ${r.faixaSazonalidade}` : "sem_dado";
    r.porteCidade = porteDe(r.populacao);
    r.indicePerformance = medianaRede > 0 ? Math.round((r.receitaPorHabitante / medianaRede) * 100) : null;
  }

  // Geográfico: lojas agrupadas pelo tamanho da cidade (habitantes); cada loja comparada com a média do seu porte.
  const ordemPorte = PORTES.map((p) => p[1]);
  const geografico = ordemPorte.map((porte) => {
    const lojas = validos.filter((r) => r.porteCidade === porte).sort((a, b) => b.receitaPorHabitante - a.receitaPorHabitante);
    const media = lojas.length ? lojas.reduce((s, r) => s + r.receitaPorHabitante, 0) / lojas.length : 0;
    for (const r of lojas) r.vsMediaPortePercent = media > 0 && lojas.length > 1 ? Number((((r.receitaPorHabitante - media) / media) * 100).toFixed(1)) : null;
    return { porte, lojas: lojas.map((r) => r.nomeLoja), mediaReceitaPorHabitante: Number(media.toFixed(4)) };
  }).filter((g) => g.lojas.length);

  // Performance: faixas pela posição contra a mediana da rede (100 = loja mediana).
  const performance = [
    { faixa: "acima da rede (120 ou mais)", min: 120, max: Infinity },
    { faixa: "na média (80 a 119)", min: 80, max: 119.999 },
    { faixa: "abaixo da rede (menos de 80)", min: -Infinity, max: 79.999 },
  ].map((f) => ({ faixa: f.faixa, lojas: validos.filter((r) => r.indicePerformance != null && r.indicePerformance >= f.min && r.indicePerformance <= f.max).sort((a, b) => b.indicePerformance - a.indicePerformance).map((r) => r.nomeLoja) }));

  const grupos = new Map<string, string[]>();
  for (const r of validos) {
    const g = grupos.get(r.grupoPadrao) ?? [];
    g.push(r.nomeLoja);
    grupos.set(r.grupoPadrao, g);
  }
  const clusters = Array.from(grupos.entries())
    .map(([grupo, lojas]) => ({ grupo, lojas }))
    .filter((c) => c.lojas.length > 1)
    .sort((a, b) => b.lojas.length - a.lojas.length);

  const gruposSazonais = new Map<string, string[]>();
  for (const r of validos) {
    if (r.grupoSazonal === "sem_dado") continue;
    const g = gruposSazonais.get(r.grupoSazonal) ?? [];
    g.push(r.nomeLoja);
    gruposSazonais.set(r.grupoSazonal, g);
  }
  const clustersSazonais = Array.from(gruposSazonais.entries())
    .map(([grupo, lojas]) => ({ grupo, lojas }))
    .filter((c) => c.lojas.length > 1)
    .sort((a, b) => b.lojas.length - a.lojas.length);

  return {
    parametros,
    lojas: resultados.sort((a, b) => (b.receitaPorHabitante ?? -1) - (a.receitaPorHabitante ?? -1)),
    clusters,
    clustersSazonais,
    geografico,
    performance,
    medianaReceitaPorHabitante: Number(medianaRede.toFixed(4)),
  };
}

// ---------- Módulo: LOJAS (cadastro de unidades — nome, CNPJ, token) ----------
//
// Cadastra/lista/desativa lojas na tabela lojas_config. O token NUNCA é devolvido pro frontend
// na listagem (só nome, CNPJ, status) — ele só entra e sai internamente na Edge Function.

async function moduloLojas(body: any) {
  const supabase = getSupabaseAdmin();
  const acao = String(body.acao ?? "listar");

  if (acao === "adicionar" || acao === "atualizar") {
    const nome = String(body.nome ?? "").trim();
    const cnpj = String(body.cnpj ?? "").trim();
    const token = String(body.token ?? "").trim();
    if (!nome || !token) throw new Error("Para cadastrar uma loja, informe pelo menos nome e token.");
    const { error } = await supabase
      .from("lojas_config")
      .upsert({ nome, cnpj: cnpj || null, token, ativo: true, atualizado_em: new Date().toISOString() }, { onConflict: "nome" });
    if (error) throw new Error(`Erro ao salvar loja: ${error.message}`);
    return { ok: true };
  }

  if (acao === "desativar" || acao === "reativar") {
    const nome = String(body.nome ?? "").trim();
    if (!nome) throw new Error("Informe o nome da loja.");
    const { error } = await supabase
      .from("lojas_config")
      .update({ ativo: acao === "reativar", atualizado_em: new Date().toISOString() })
      .eq("nome", nome);
    if (error) throw new Error(`Erro ao atualizar status da loja: ${error.message}`);
    return { ok: true };
  }

  // acao === "listar" — nunca inclui o token na resposta.
  const { data, error } = await supabase
    .from("lojas_config")
    .select("nome, cnpj, ativo, criado_em")
    .order("nome", { ascending: true });
  if (error) throw new Error(`Erro ao listar lojas: ${error.message}`);
  return { lojas: data ?? [] };
}

// ---------- Roteador principal ----------

serve(async (req) => {
  corsHeaders["Access-Control-Allow-Origin"] = origemPermitida(req);
  reiniciarMedicao();
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  let acesso: Acesso;
  try { acesso = await obterAcesso(req); } catch (e) {
    if (e instanceof ErroAcesso) return respostaErroAcesso(e, corsHeaders);
    throw e;
  }
  // franqueado/colaborador não veem erro técnico (token, CNPJ, VarejOnline): só o aviso de falar com a franqueadora
  const M = <T,>(o: T): T => (acesso.todas ? o : mascararErrosConfig(o));
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

  const apiBase = Deno.env.get("VAREJONLINE_API_BASE")!;

  if (req.method === "GET") {
    try {
      const lojasTokens = await getLojasTokens();
      const nomes = Object.keys(lojasTokens).filter((n) => acesso.todas || acesso.lojas.includes(n));
      return new Response(JSON.stringify({ lojas: nomes }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    } catch (err) {
      return new Response(JSON.stringify(M({ error: semToken(err) })), {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  try {
    const body = await req.json().catch(() => ({}));
    const modulo = String(body.modulo ?? "");
    if (acesso.trocarSenha) throw new ErroAcesso("Troque a senha temporária antes de continuar.", 403);
    // Colaborador do franqueado: só as telas que o franqueado liberou (o resto é negado aqui, não só escondido).
    if (acesso.papel === "colaborador") {
      const tem = (...m: string[]) => m.some((x) => (acesso.modulos ?? []).includes(x));
      const acao = String(body.acao ?? "listar");
      const ok = modulo === "recorrente" || (modulo === "metas" && acao === "listar") || (modulo === "sazonal" && tem("sazonal"))
        || (modulo === "estoque" && tem("estoque", "central", "vendedores")) || (modulo === "financeiro" && tem("central"));
      if (!ok) throw new ErroAcesso("Seu acesso de colaborador não inclui esta função. Fale com o franqueado da loja.", 403);
    }
    // Franqueado: só as lojas liberadas; benchmark e cadastro de lojas são da equipe.
    if (["recorrente", "sazonal", "estoque", "financeiro"].includes(modulo)) body.lojas = lojasDoAcesso(acesso, body.lojas);
    if (modulo === "benchmark") exigirPapel(acesso, "admin", "equipe");
    if (modulo === "lojas") { if (String(body.acao ?? "listar") === "listar") exigirPapel(acesso, "admin", "equipe"); else exigirPapel(acesso, "admin"); }
    if (modulo === "metas") {
      if (["salvar", "salvarVarias"].includes(String(body.acao ?? "listar"))) {
        exigirPapel(acesso, "admin", "equipe");
        if (body.acao === "salvarVarias") { const validas = new Set(Object.keys(await getLojasTokens())); for (const m of body.metas ?? []) if (!validas.has(String(m.loja))) throw new Error(`Loja desconhecida: ${m.loja}`); }
      }
      else if (!acesso.todas) {
        const r: any = await moduloMetas(body);
        return json({ metas: (r.metas ?? []).filter((m: any) => acesso.lojas.includes(m.loja)) });
      }
    }

    // Benchmark: agrupa métricas já calculadas loja a loja (não consulta a VarejOnline).
    if (modulo === "benchmark" && body.acao === "agrupar") {
      const metricas = Array.isArray(body.metricas) ? body.metricas : [];
      return new Response(JSON.stringify(agruparBenchmark(metricas, body.parametros ?? {})), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // O módulo de cadastro de lojas não precisa da lista de tokens carregada de antemão.
    if (modulo === "lojas") {
      const resultado = await moduloLojas(body);
      return new Response(JSON.stringify(resultado), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const lojasTokens = await getLojasTokens();

    let resultado;
    switch (modulo) {
      case "recorrente":
        resultado = await moduloRecorrente(apiBase, lojasTokens, body);
        break;
      case "sazonal":
        resultado = await moduloSazonal(apiBase, lojasTokens, body);
        break;
      case "estoque":
        resultado = await moduloEstoque(apiBase, lojasTokens, body);
        break;
      case "financeiro":
        resultado = await moduloFinanceiro(apiBase, lojasTokens, body);
        break;
      case "metas":
        resultado = await moduloMetas(body);
        break;
      case "benchmark":
        resultado = await moduloBenchmark(apiBase, lojasTokens, body);
        break;
      default:
        return new Response(JSON.stringify({ error: `Módulo desconhecido: "${modulo}". Use recorrente, sazonal, estoque, financeiro, metas, benchmark ou lojas.` }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
    }

    return new Response(JSON.stringify(M(resultado && typeof resultado === "object" && !Array.isArray(resultado) ? { ...resultado, _desempenho: resumoMedicao() } : resultado)), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (err) {
    if (err instanceof ErroAcesso) return respostaErroAcesso(err, corsHeaders);
    return new Response(JSON.stringify(M({ error: semToken(err) })), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
