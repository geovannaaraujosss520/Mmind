# Segurança do Insight SSS — checklist

Última revisão: 24/11/2026 (varredura antes de liberar aos franqueados em 01/12).

## Onde ficam as chaves

| Chave | Onde fica | Quem usa | Nunca colocar em |
|---|---|---|---|
| `PEDIDOS_API_KEY`, `CENTRAL_API_KEY_PEDIDOS` (Central do Franqueado) | Supabase → Edge Functions → Secrets | funções | GitHub, Hostinger, painel, chat |
| `APP_PASSCODE` (senha do time) | Supabase → Secrets | funções | idem |
| `AQUECER_CHAVE` | Supabase → Secrets **e** GitHub → Actions secrets | pré-aquecimento | código, Hostinger |
| Token VarejOnline de cada loja | tabela `lojas_config` (via tela Lojas) | funções | qualquer arquivo |
| `SUPABASE_SERVICE_ROLE_KEY` | automático no Supabase | funções | **qualquer outro lugar** |
| Chave pública (anon / publishable) | Supabase (o painel busca em `?config=1`) | login no navegador | — é pública por natureza; a proteção são as RLS |

A Hostinger **não precisa de nenhuma chave**: ela só entrega os arquivos do painel (ramo `site`).

## Verificações feitas no código (09/11/2026)
- Histórico do Git (todos os commits): nenhum token, senha, chave de API ou JWT encontrado. Só `.env.example` com valores de exemplo.
- Respostas das funções nunca devolvem tokens das lojas (`listar` lojas seleciona só nome/CNPJ/status).
- Mensagens de erro da VarejOnline não incluem a URL com token.
- Todas as tabelas criadas pelo Insight têm RLS ligada (acesso só pelas funções).
- Senha do time e chave de aquecimento comparadas em tempo constante; tentativa errada espera 0,4 s, 0,8 s, 1,2 s… (até 8 s) por IP.
- Login vale 24 horas: depois disso o painel sai sozinho e pede a senha de novo. No login por e-mail o servidor também recusa o token (hora do login no campo `amr` do token), mesmo que o navegador tente renovar.
- A senha do time não fica mais gravada no navegador (versões antigas guardavam em `sss_senha_mastermind`; o painel apaga ao abrir).
- Permissão por loja conferida no servidor (franqueado não acessa outra loja nem pelo console do navegador).

## Varredura de 24/11/2026
- Histórico do Git (252 commits) varrido de novo: nenhum JWT, `sb_secret`, `sk_`, `ghp_`, chave AWS, chave privada, senha ou URL com token. Nenhum CPF, telefone ou e-mail real no repositório.
- Todas as 13 tabelas das migrations têm RLS ligada e **nenhuma política** → só as funções (service role) leem e gravam.
- Funções: nenhum `console.log` com dados; erros sem token. `?config=1` devolve só URL do projeto, chave pública (anon) e se o login é obrigatório.
- Permissões conferidas módulo a módulo (compras e mastermind): franqueado só vê as próprias lojas; fornecedores, diagnóstico, catálogo, benchmark, vínculos da rede e cadastro de lojas exigem equipe/admin; usuários e edição de lojas só admin.
- `sincronizarCentral` pode ser chamado por qualquer usuário logado (as telas do franqueado precisam). É limitado a 180 dias, incremental e devolve só contagens — sem risco de dado.
- Service worker não guarda respostas das funções (só o HTML, ícones e manifest).
- Modo demonstração é só no navegador; o servidor continua aplicando a permissão real.
- **Corrigido:** proteção contra HTML/script injetado nos dados. Nome de cliente, produto ou vendedor digitado no sistema de uma loja podia virar código no painel de quem vê a rede (admin). Agora toda resposta das funções troca `< > "` por `‹ › ”` antes de qualquer tela usar.
- DRE: oculto para franqueado só na tela; o servidor ainda devolve o financeiro da própria loja (necessário para faturamento e meta). Não expõe outra loja.

## Pendências (fazer no Supabase)
1. **Conferir RLS das tabelas antigas** (`lojas_config`, `metas_faturamento`, `pedidos_vinculos`, `perfil_lojas` e outras). Rode no SQL Editor:
   ```sql
   select c.relname as tabela,
          c.relrowsecurity as rls_ligada,
          (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname) as politicas
   from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
   order by rls_ligada, tabela;
   ```
   Qualquer linha com `rls_ligada = false` precisa de: `alter table public.NOME_DA_TABELA enable row level security;`
   (as funções usam a service role e continuam funcionando). Se alguma tabela tiver política liberando `anon`/`public`, revisar.
2. **`LOGIN_OBRIGATORIO=true` ligado em 10/12/2026.** A senha do time não entra mais; cada pessoa usa o próprio e-mail e senha.
3. **Trocar a `AQUECER_CHAVE`** por uma gerada só por vocês (a atual passou pelo chat). Mesmo valor no Supabase e no GitHub.
4. **Senha do time forte** (`APP_PASSCODE` com 20+ caracteres) enquanto ela existir.
5. Supabase → Authentication: cadastro público desligado (*Allow new users to sign up* = off) e, se possível, MFA para administradores.
6. Rotacionar a chave da Central (`PEDIDOS_API_KEY`/`CENTRAL_API_KEY_PEDIDOS`) se ela já foi colada em algum lugar fora do Supabase (planilha, e-mail, chat, Hostinger).

## Colaborador do franqueado

- O bloqueio é feito nas Edge Functions, não só escondendo as telas. `exigirModuloColab` (sss-compras) e o filtro equivalente em sss-mastermind negam qualquer módulo que não esteja liberado para o colaborador.
- `todas` agora vale só para admin e equipe. Um papel novo nunca herda a rede inteira por engano.
- O franqueado só altera as telas (`modulosColaborador`) de colaboradores cujas lojas são todas dele. Ele não cria, não desativa e não vê senhas.

## Varredura de 10/12/2026

- **Histórico do repositório:** nenhum token, chave ou senha encontrado. O `.env.example` só tem nomes de variáveis.
- **Banco (anon key):** as 16 tabelas e o Storage devolvem vazio para quem não tem login. O RLS está ligado em todas e não há policies, então só as Edge Functions (service role) leem.
- **Auth:** cadastro aberto desligado (`disable_signup`). Só e-mail e senha como provedor. Login obrigatório ligado.
- **Edge Functions:** sem login só respondem `?config` (URL e anon key, que são públicas) e o aquecimento (`x-aquecer-chave`, com freio de tentativas). Todo o resto exige usuário, com loja e papel checados no servidor.
- **Corrigido:**
  - XSS: a descrição do produto (vem da VarejOnline) e os nomes de loja entravam no HTML sem escape nas telas Compra Recorrente e Sazonal, Lojas e avisos do DRE. Agora usam `esc()`, que também escapa aspas simples.
  - Scripts de CDN (supabase-js, Leaflet e Leaflet.heat) com `integrity` (SRI) e versões fixas.
  - CSP mínima no `.htaccess`: `frame-ancestors 'none'`, `base-uri`, `object-src`, `form-action`.
- **Pendências recomendadas (configuração, não código):**
  - Supabase Auth: senha mínima de 8 caracteres e proteção contra senha vazada.
  - Repositório GitHub público: o código e o endereço do projeto ficam visíveis. Os segredos não estão no código.

## Publicação sem derrubar o painel (14/12/2026)

Depois da queda do login de 14/12 (09h28–14h10), toda publicação das Edge Functions passa por:
- **antes do merge:** workflow "Testar funções" no PR (sobe as funções e confere CORS, `?config` do login e 401 sem login);
- **antes de publicar:** o mesmo teste no "Deploy Edge Functions" (se falhar, nada vai ao ar);
- **depois de publicar:** conferência das funções no ar; se o básico quebrar, o deploy **volta sozinho** para a versão anterior.
Regras completas em `CLAUDE.md`.
