// Erros de configuração/integração (token, CNPJ, VarejOnline, cadastro em Lojas) só fazem sentido para a franqueadora.
// Para franqueado e colaborador, a resposta troca essas mensagens por um aviso único: falar com a franqueadora.
export const MSG_FRANQUEADORA = 'Não foi possível carregar os dados desta loja. Entre em contato com a franqueadora.';

const TECNICO = /token|CNPJ|VarejOnline|em Lojas|API_BASE|SUPABASE|HTTP \d{3}|\(\d{3}\)|resposta inv[aá]lida|fetch|timed? ?out|ECONN|Unexpected|JSON/i;
const CHAVE_ERRO = /erro|error|aviso|falha|motivo|mensagem/i;

// mantém o nome da loja no começo ("SSS X: ...") para o franqueado saber qual unidade falhou
export const mensagemParaLoja = (m: string) => {
  if (!TECNICO.test(m)) return m;
  const pre = /^(SSS [^:]{1,40}):\s/.exec(m);
  return pre ? `${pre[1]}: ${MSG_FRANQUEADORA}` : MSG_FRANQUEADORA;
};

// Percorre a resposta e troca as mensagens técnicas em campos de erro/aviso. Barato: só percorre se o texto aparecer.
export function mascararErrosConfig<T>(o: T): T {
  let txt: string;
  try { txt = JSON.stringify(o); } catch { return o; }
  if (!txt || !TECNICO.test(txt)) return o;
  const andar = (v: any, emErro: boolean): any => {
    if (typeof v === 'string') return emErro ? mensagemParaLoja(v) : v;
    if (Array.isArray(v)) return v.map((x) => andar(x, emErro));
    if (v && typeof v === 'object') {
      const r: any = {};
      for (const [k, x] of Object.entries(v)) r[k] = andar(x, emErro || CHAVE_ERRO.test(k));
      return r;
    }
    return v;
  };
  return andar(o, false);
}
