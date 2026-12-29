---
name: grilling
description: Entrevista estruturada de alinhamento para o fork `@wayapiteam/zapo`. Abre em mudanças médias ou estruturais (protocolo, API pública, stores, lifecycle, sync com upstream) e sempre que o usuário pedir para estressar uma ideia ou acionar /grill-me.
---

# Grilling – Entrevista de alinhamento

Entreviste o usuário até atingirem um entendimento compartilhado e sem suposições abertas. Mapeie isso como uma **árvore de decisões**: cada decisão se ramifica nas decisões dependentes dela.

Antes de abrir qualquer rodada, estabeleça o resultado observável, as restrições e o sinal de sucesso a partir do pedido e das fontes do projeto (`src/`, `packages/`, `spec/`, `docs/fork-maintenance.md`, `wa-web/`/`wa-mob/` quando presentes e o upstream `vinikjkkj/zapo`). Busque fatos no repositório antes de perguntar; perguntas existem apenas para escolhas de design, contrato ou risco que mudem o resultado e não estejam resolvidas pelo pedido ou pelo protocolo.

## Quando abrir

- **Typo, doc, hotfix óbvio ou bugfix isolado sem ambiguidade:** **não** abre `grilling`.
- **Melhoria pequena ou fix pontual em 1 PR:** no máximo **1 rodada** de perguntas – ou **0 perguntas** se o pedido, o código e o protocolo já fecharem o contrato.
- **Mudança estrutural, de protocolo, de API pública, de store/migração, de lifecycle ou de integração com upstream:** rodadas até esvaziar a fronteira de decisões, com plano/spec claro antes de codificar.

## Formato de uma rodada

Trabalhe a árvore em **rodadas**. A **fronteira** é o conjunto de todas as decisões independentes cujos pré-requisitos já foram acordados: as perguntas que você pode fazer _agora_ sem chutar respostas que ainda não ouviu. Agrupe dúvidas independentes na mesma rodada; uma pergunta dependente espera a decisão da rodada anterior.

```markdown
❓ **Q1** - **<título da pergunta>**: <contexto, alternativas reais e consequências>

➡️ <recomendação fundamentada>

---

❓ **Q2** - **<título da pergunta>**: <contexto, alternativas reais e consequências>

➡️ <recomendação fundamentada>
```

Apresente alternativas, consequências e uma recomendação fundamentada, sem induzir concordância.

## Checklist de fronteira do `zapo`

Em todo alinhamento médio ou estrutural, garanta que a fronteira cubra explicitamente o que se aplicar ao risco:

1. **Pergunta do Primeiro Dia + protocolo (`index-first`) e upstream:** antes de propor qualquer tag, atributo, fluxo, opção ou abstração nova, validar o comportamento contra `wa-web/` / `wa-mob/` (ou `vinikjkkj/wa-diff` quando ausentes), checar se o upstream `vinikjkkj/zapo` já tratou o assunto, e inspecionar `src/` e `packages/` para listar o que já existe para reusar ou estender.
2. **Escopo, divergência do fork e "o que não fazer":** fronteiras explícitas, cortes YAGNI (_o que decidimos NÃO criar agora porque já existe X ou não tem consumidor Y_) e impacto nos contratos de [`docs/fork-maintenance.md`](../../../docs/fork-maintenance.md) – evitar divergências desnecessárias com o upstream que compliquem upgrades futuros.
3. **API pública, tipos e empacotamento CJS/ESM:** exports em `src/index.ts` e subpaths (`@wayapiteam/zapo/*`), retrocompatibilidade com consumidores (`@wayapiteam/zapo` e `@wayapiteam/zapo-store-sqlite`), e garantia de que erros e logs não vazem segredos, chaves ou payloads binários crus.
4. **Stores, migrações e cache:** se a mudança toca contratos em `src/store/contracts/`, avaliar o impacto nos providers (`store-sqlite`, `store-postgres`, `store-mysql`, `store-redis`, `store-mongo`, `memory`, `noop`) e em `TRANSFER_POLICY` (`packages/store-sqlite/src/session-transfer.ts`); preferir estado bounded em memória quando evitar migração de schema sem perder segurança.
5. **Lifecycle, concorrência, retries e performance (`performance-first`):** gerações de conexão em `WaComms`, filas/budgets de entrada, deduplicação (`PromiseDedup`), limites de memória (`setBoundedMapEntry`), custo de criptografia/SKDM em grupos grandes, reconexão e logout.
6. **Estratégia de validação:** quais cenários serão cobertos em unitários, em cross-checks no `packages/fake-server` e no build CJS/ESM + `store-sqlite`, sem nunca depender de contas ou servidores de produção.

## Regras de condução

- **Alto impacto:** em mudanças envolvendo transporte/Noise, Signal/SKDM, lifecycle/reconexão, migrações SQLite ou contratos públicos do fork, explicite brevemente o contrato entendido, o dono da decisão e um cenário concreto que poderia refutar a abordagem.
- **Tratar sugestões como hipóteses:** confronte soluções sugeridas com o código e o protocolo reais e procure um contraexemplo concreto antes de adotá-las. Registre suposições materiais e seus limites; nunca invente tags, atributos ou regras de protocolo para preencher lacunas. Se uma decisão continuar aberta, pause somente a parte dependente e avance na investigação independente.
- **Sem concordar de primeira:** apresente 2 a 3 caminhos viáveis com prós e contras quando houver alternativa real – questione premissas frágeis em vez de apenas validar o primeiro pedido.
- **Achar fatos é trabalho do agente, nunca do usuário:** pesquise código, testes, specs, bundles de referência e histórico git/upstream antes de formular qualquer pergunta.
- **Parar na hora certa:** encerre as perguntas assim que houver informação suficiente para executar o escopo autorizado, sem pedir reconfirmação final redundante.
- **Encerramento:**
    - Em mudanças pequenas (1 PR), após a eventual rodada única (ou 0 perguntas se já fechado), siga direto para implementação.
    - Em mudanças estruturais, só comece a codificar quando a fronteira estiver vazia (sem suposições tácitas) e o alinhamento estiver confirmado pelo usuário.
