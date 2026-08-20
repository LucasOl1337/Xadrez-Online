# 9Router — ChessCam / Sennin

## Oficial (usar)

| Item | Valor |
|------|--------|
| VM | `68.183.26.96` (`sennin-core-01`) |
| Docker | container `9router` → host `127.0.0.1:20129` |
| Dashboard (browser, IP allowlist casa) | `http://68.183.26.96:20128/dashboard` |
| API interna (Maestro/Aurora na própria VM) | `http://127.0.0.1:20129/v1` |
| API pública p/ Cloudflare Workers | `https://chess-router.bombapvp.com/v1` |
| Uso | **Maestro, Aurora (bots WhatsApp), Yume/Sennin, ChessCam Arena** |

### Por que `chess-router.bombapvp.com`

O Cloudflare Worker **não consegue** chamar IP cru na porta `20128` (restrição de fetch do CF + nginx do dashboard com allowlist do IP de casa).

Solução canônica: **Cloudflare Tunnel** já rodando na VM (`/etc/cloudflared/bombapvp-lab.yml`):

- hostname `chess-router.bombapvp.com` → `http://127.0.0.1:20129` (mesmo 9router oficial)

Há também nginx opcional em `:8443` (`9router-public-api`) como fallback HTTP; o caminho preferido do ChessCam é o tunnel HTTPS.

ChessCam (Cloudflare Worker `chess.luca-ai.com.br`) secrets:

- `NINE_ROUTER_BASE_URL` = `https://chess-router.bombapvp.com/v1`
- `NINE_ROUTER_API_KEY` = key dedicada **ChessCam Cloudflare Worker** no 9router da VM  
  (não commitar a key; tabela `apiKeys` em `/opt/9router/data/db/data.sqlite`)

Diagnóstico ao vivo (host + fingerprint da key, sem secret completo):

- `https://chess.luca-ai.com.br/api/agent-upstream`
- `https://chess.luca-ai.com.br/api/agent-upstream?probe=1` (completion de teste)

## Legado (existe, não usar por enquanto)

| Item | Valor |
|------|--------|
| Host | `https://aurora.simple-ai.cc` |
| API | `https://aurora.simple-ai.cc/v1` |
| Dashboard | `https://aurora.simple-ai.cc/dashboard` |
| IP DNS | `163.176.224.114` (Oracle Always Free, Caddy) |
| Origem | Infra antiga do Nexarq/Aurora (maio/2026): Caddy com failover PC Tailscale + 9router na Oracle |
| Status | **Mantido no ar**, mas **fora do caminho canônico** dos produtos Sennin/Maestro/ChessCam |

Não apagar sem auditoria: ainda pode haver scripts/secrets antigos apontando para cá. Preferência atual: **só documentar e ignorar**.

## Por que a Arena “jogava” sem aparecer no dashboard `68.183…`

Até a migração (2026-07-22), o Worker do ChessCam apontava para o **legado** `aurora.simple-ai.cc`.  
O Usage em `68.183.26.96` só reflete a instância oficial da VM.

Depois da migração, partidas da Arena usam a key **ChessCam Cloudflare Worker** no 9router da VM  
(via tunnel `chess-router.bombapvp.com`). Devem aparecer em  
`http://68.183.26.96:20128/dashboard` → Usage.

Diagnóstico: `https://chess.luca-ai.com.br/api/agent-upstream` deve mostrar  
`host=chess-router.bombapvp.com` e `ok=true`.
