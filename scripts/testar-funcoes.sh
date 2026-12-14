#!/usr/bin/env bash
# Teste de fumaça das Edge Functions: o que o login e qualquer tela precisam para abrir.
#   local    → sobe cada função no runner (Deno) com variáveis falsas e testa (antes de publicar)
#   producao → testa as funções publicadas no Supabase (depois de publicar)
# Falha (exit 1) se qualquer resposta básica quebrar: é o que impede um deploy de derrubar o login.
set -u
MODO="${1:-local}"
PROD="https://cyxerqtlkhubrkcjqcmx.supabase.co/functions/v1"
ORIGEM="https://insight.santosantosantofranquia.com.br"
falhas=0

checar() { # nome esperado obtido
  if [ "$2" = "$3" ]; then echo "  ok   $1 ($3)"; else echo "  FALHA $1: esperado $2, veio $3"; falhas=$((falhas+1)); fi
}

testar() { # base função
  local base="$1" fn="$2" url="$1/$2"
  echo "== $fn ($base)"
  checar "OPTIONS (CORS)" 200 "$(curl -s -o /dev/null -w '%{http_code}' -m 30 -X OPTIONS -H "Origin: $ORIGEM" "$url")"
  local h b
  h=$(curl -s -D - -o /tmp/corpo -m 30 -X POST -H "Origin: $ORIGEM" -H 'Content-Type: application/json' -d '{}' "$url")
  checar "POST sem login → 401" 401 "$(echo "$h" | head -1 | awk '{print $2}')"
  checar "POST sem login tem CORS" 1 "$(echo "$h" | grep -ic '^access-control-allow-origin' | tr -d ' ')"
  b=$(cat /tmp/corpo); checar "POST sem login responde JSON com error" 1 "$(echo "$b" | grep -c '"error"')"
  if [ "$fn" = "sss-compras" ]; then
    h=$(curl -s -D - -o /tmp/corpo -m 30 -H "Origin: $ORIGEM" "$url?config=1")
    checar "GET ?config (login) → 200" 200 "$(echo "$h" | head -1 | awk '{print $2}')"
    checar "GET ?config tem CORS" 1 "$(echo "$h" | grep -ic '^access-control-allow-origin' | tr -d ' ')"
    checar "GET ?config traz loginObrigatorio" 1 "$(grep -c '"loginObrigatorio"' /tmp/corpo)"
  fi
}

if [ "$MODO" = "local" ]; then
  export SUPABASE_URL="http://127.0.0.1:9" SUPABASE_ANON_KEY="anon-teste" SUPABASE_SERVICE_ROLE_KEY="service-teste" \
         LOGIN_OBRIGATORIO="true" VAREJONLINE_API_BASE="http://127.0.0.1:9" PEDIDOS_API_KEY="" AQUECER_CHAVE="chave-teste"
  for fn in sss-compras sss-mastermind; do
    deno run -A --quiet "supabase/functions/$fn/index.ts" > "/tmp/$fn.log" 2>&1 &
    pid=$!
    for i in $(seq 1 60); do curl -s -o /dev/null -m 2 -X OPTIONS http://127.0.0.1:8000/ && break; sleep 1; done
    base="http://127.0.0.1:8000" # localmente a função responde na raiz
    echo "== $fn (local)"
    checar "OPTIONS (CORS)" 200 "$(curl -s -o /dev/null -w '%{http_code}' -m 30 -X OPTIONS -H "Origin: $ORIGEM" "$base/")"
    h=$(curl -s -D - -o /tmp/corpo -m 30 -X POST -H "Origin: $ORIGEM" -H 'Content-Type: application/json' -d '{}' "$base/")
    checar "POST sem login → 401" 401 "$(echo "$h" | head -1 | awk '{print $2}')"
    checar "POST sem login tem CORS" 1 "$(echo "$h" | grep -ic '^access-control-allow-origin' | tr -d ' ')"
    checar "POST sem login responde JSON com error" 1 "$(grep -c '"error"' /tmp/corpo)"
    if [ "$fn" = "sss-compras" ]; then
      h=$(curl -s -D - -o /tmp/corpo -m 30 -H "Origin: $ORIGEM" "$base/?config=1")
      checar "GET ?config (login) → 200" 200 "$(echo "$h" | head -1 | awk '{print $2}')"
      checar "GET ?config tem CORS" 1 "$(echo "$h" | grep -ic '^access-control-allow-origin' | tr -d ' ')"
      checar "GET ?config traz loginObrigatorio" 1 "$(grep -c '"loginObrigatorio"' /tmp/corpo)"
    fi
    kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
    if [ "$falhas" -gt 0 ]; then echo "--- log de $fn ---"; tail -40 "/tmp/$fn.log"; fi
  done
else
  testar "$PROD" sss-compras
  testar "$PROD" sss-mastermind
fi

if [ "$falhas" -gt 0 ]; then echo "❌ $falhas verificação(ões) falharam"; exit 1; fi
echo "✅ funções respondendo normalmente"
