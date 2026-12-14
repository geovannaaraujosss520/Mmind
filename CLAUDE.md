# Regras do repositório (Insight SSS)

## Nada pode derrubar o painel: regra de publicação

Em 14/12/2026 uma mudança nas Edge Functions derrubou o login por quase 5 horas (um `resp` local
declarado dentro do `Deno.serve` era usado antes de existir; o `?config` do login respondia erro).
Para isso não se repetir:

1. **Toda mudança em `supabase/functions/**` passa pelo teste "Testar funções" no PR** e só é
   mesclada com ele **verde**. O teste sobe cada função no runner e confere: CORS (OPTIONS),
   `GET ?config` do login (200, com `loginObrigatorio`) e `POST` sem login (401 em JSON, com CORS).
   Rode também localmente quando possível: `bash scripts/testar-funcoes.sh local`.
2. **Depois de mesclar, acompanhe o "Deploy Edge Functions" até o fim.** Ele testa de novo antes
   de publicar, confere as funções no ar e, se o básico quebrar, **volta sozinho** para a versão
   anterior e fica vermelho. Vermelho = avisar a franqueadora na hora e corrigir antes de qualquer
   outra coisa.
3. **Depois do deploy, confira o login de verdade** no site (tela de e-mail e senha aparecendo).
4. Dentro do `Deno.serve` (e de qualquer função), **não declare variável com o mesmo nome de uma
   de fora** (`resp`, `cors`, `a`…): em JavaScript a de dentro vale para a função inteira e quebra
   o que vem antes dela.
5. Ao acrescentar uma rota/ação nova que roda antes do login, inclua uma verificação dela em
   `scripts/testar-funcoes.sh`.
6. Mudança temporária (diagnóstico, exportação avulsa) sai do app assim que termina, pelo mesmo
   caminho de PR + teste.

## Outras regras do projeto

- O repositório é **público**: nunca commitar tokens, senhas ou dados de clientes. Segredos ficam no
  Supabase ou nos Secrets do GitHub.
- SQL (migrações) quem roda é a franqueadora.
- Enviar pedidos à Central exige confirmação humana.
- Franqueado e colaborador não veem o que não podem usar nem mensagens técnicas
  ("o que ele não vê ele não precisa saber").
