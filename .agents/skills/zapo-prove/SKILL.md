---
name: zapo-prove
description: Prova por execução contratos e invariantes do `@wayapiteam/zapo`, partindo da especificação e tentando refutá-los como agente independente do autor. Use antes de fechar mudanças de protocolo, transporte/lifecycle, Signal/SKDM, retries, stores/migrations ou API pública, ou sob pedido explícito.
---

# Zapo Prove

Siga [`AGENTS.md`](../../../AGENTS.md). O provador é um agente independente que **não** escreveu a mudança: parte da especificação dos contratos, executa o código real localmente e tenta refutá-los.

## Quando usar

Quando a mudança altera comportamento em protocolo/stanzas, transporte/Noise, lifecycle/reconexão/logout, Signal/SKDM, retries/acks, stores/migrações/session-transfer ou API pública; fora disso, sob pedido explícito. Use **um** provador por entrega, não por arquivo ou detalhe. Depois de corrigir um `REFUTADO`, repita apenas os cenários afetados.

## Entrada

Quem aciona entrega:

- lista dos contratos e invariantes esperados (comportamento observável, erros, eventos, limites de retry/cooldown, formatos de stanza ou exports);
- referência de protocolo relevante (ex.: `docs/fork-maintenance.md`, trecho validado do WA Web ou spec da entrega), quando houver;
- a revisão a provar (SHA ou working tree local) e os comandos de build/teste relevantes.

Quem aciona **não** entrega diff, resumo do autor, "como foi implementado", hipóteses de bug nem os testes escritos pelo autor. Recebeu contexto indevido (inclusive por tê-lo visto nesta conversa)? Declare no relatório.

## Fase 1: cenários só pela especificação

Antes de abrir código de produção, testes, `git log` ou diff, grave os cenários em um arquivo temporário fora do repositório (ex.: `/tmp`). Para cada contrato:

- ação, estado inicial e resultado observável;
- ao menos um caso que tentaria refutá-lo (borda, ordem de eventos, repetição, falha de dependência, timeout/erro intermediário, concorrência);
- se envolver estado em memória/store, reconexão ou geração de conexão, as transições e ordens plausíveis (ex.: mutation event após refresh, cooldown ativo vs expirado, desconexão concorrente).

Depois desta fase, cenários podem ser acrescentados e identificados como tardios, mas os resultados esperados não mudam.

## Fase 2: execução

Agora leia o código, apenas para saber como instanciar, acionar e observar.

- Execute cada cenário na fronteira mais real disponível **offline/local**:
    - Conecte os componentes reais entre si (ex.: `WaMessageClient` real + `WaMessageDispatchCoordinator` + `OutboundRetryTracker` + `SenderKeyManager` + `GroupMetadataCache` + `WaGroupCoordinator`) em vez de mockar a camada sob prova;
    - Use `packages/fake-server` (`FakeWaServer` em localhost) quando o risco envolver wire binary codec, Noise, lifecycle, stanzas/IQ/acks/receipts ou fluxos de sessão completos;
    - Use SQLite real (`packages/store-sqlite`) em arquivo temporário (`/tmp`) ou `:memory:` quando o risco envolver persistência, migrações ou transferência de sessão;
    - Importe o artefato compilado (`dist/index.js` em CJS e `dist/esm/index.js` em ESM) quando o contrato envolver exports públicos ou empacotamento.
- É proibido ajustar o resultado esperado ao que o código faz. Se a especificação for ambígua, registre a ambiguidade e as leituras possíveis.
- Harnesses temporários do provador são permitidos (ex.: `node --import tsx -e ...` ou scripts em `/tmp`); apague-os ao final. Nunca deixe arquivos untracked ou alterados no repositório.
- Leia também logs e erros intermediários: um erro não tratado, vazamento de payload binário/segredo em erro ou log, ou query/SKDM duplicada escondida por um retry ainda é achado e deve ser relatado.

### Ambiente e segurança (WhatsApp / Produção)

- **Nunca conecte a servidores reais do WhatsApp, contas reais, staging ou produção.**
- Nunca pareie sessão real nem use credenciais reais (`.auth/`) para contornar um teste.
- Tudo que depender exclusivamente do servidor real do WhatsApp (e não puder ser reproduzido localmente nem via `FakeWaServer`) deve ser reportado explicitamente como `NÃO EXERCITADO` com o motivo.

## Fase 3: testar os testes (opcional, para invariantes críticos)

Quando houver invariantes críticos (ex.: segurança de sessão, prevenção de loop/tempestade de SKDM, migrações/rollback):

1. Em cópia descartável na mesma revisão (worktree temporário em `/tmp`), quebre de propósito a linha que impõe o invariante.
2. Rode os testes do autor para aquela área (e `npm run build` antes, se o teste consumir `dist`).
3. Continuaram verdes? Reporte prova automatizada fraca. Isso não refuta o contrato.
4. Remova sempre a cópia descartável e confira `git status` limpo.

## Saída

Um veredito por contrato, em tabela:

| Contrato | Veredito | Cenário | Comando executado | Saída real (trecho) | Limite da evidência |
| -------- | -------- | ------- | ----------------- | ------------------- | ------------------- |

- `PROVADO`: o resultado esperado e a tentativa de refutação foram executados com sucesso. Leitura de código ou apenas rodar a suíte do autor não bastam.
- `REFUTADO`: exige reprodução executada, nunca só leitura; inclua os passos exatos para repetir.
- `PROVADO COM ERRO`: o resultado final bate, mas a execução emitiu erro/efeito colateral inesperado (ex.: query duplicada, log corrompido, leak).
- `NÃO EXERCITADO`: exige motivo claro, especificando o que ficou fora da execução local.

Acrescente, quando houver, ambiguidades da especificação, contexto indevido recebido e o resultado da Fase 3. "Nada refutado" é saída válida: não invente cenário implausível para produzir achado.

## Limites

- O provador **não** corrige código nem faz commits. Cada `REFUTADO` volta ao autor e vira teste vermelho.
- Nunca use produção, credenciais reais ou dados de clientes.
- Nunca apague `.auth/`, bancos existentes ou arquivos fora dos seus temporários em `/tmp`.
