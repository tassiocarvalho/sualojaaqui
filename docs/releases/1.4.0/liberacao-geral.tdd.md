# Liberação geral 1.4.0 — evidências (TDD)

Branch `liberacao-geral`, a partir de `849faec` (main do piloto). Jornadas derivadas do pedido de
correção dos dois problemas restantes; ECC: `tdd-workflow`, `e2e-testing`, `typescript-reviewer`,
`database-reviewer`.

## Jornadas

1. Como dona da loja, quero que o turno de um terminal aberto em dois aparelhos só feche depois que
   a sangria/suprimento pendente de um deles for resolvida (ou depois de uma transferência com
   supervisor e gaveta contada), para a gaveta nunca fechar com diferença inexplicada.
2. Como gerente, quero que a venda offline antiga (sem `kitComponents`) de um kit que depois virou
   produto simples baixe os itens que o kit tinha na data, e que, na dúvida, eu valide antes de o
   estoque mudar.

## Problema 1 — fechamento do mesmo turno em dois aparelhos

- **Causa:** o turno era só do nome do terminal (todo aparelho começa como "Caixa 01"). A
  pendência fica no aparelho A; se o envio nem saiu, o servidor não sabe dela, e o aparelho B fechava.
  Além disso, o fechamento por um operador que não abriu o turno respondia 404 depois de fechar.
- **Correção:** cada aparelho manda `X-Device-Id` (guardado nele). `cash_sessions.deviceId` = aparelho
  que abriu; sangria, suprimento e fechamento de outro aparelho → 409 `CASH_OTHER_DEVICE`, conferido
  antes do supervisor e de novo com o caixa travado (`lockCashSessionRow`). Transferência
  `POST /cash/:id/transfer`: permissão `cash:transfer` ou supervisor, gaveta contada, esperado visto na
  tela conferido sob trava exclusiva (`CASH_CHANGED`), idempotente pelo id (`lockOperation`), tabela
  `cash_transfers` e auditoria `cash.transfer`. Turno anterior à regra: o primeiro aparelho que abre a
  tela do caixa fica com ele. Tela: aviso, fechamento e lançamento bloqueados, diálogo de transferência.
- **RED (antes, `b77edbf`):** B fecha com R$ 55,00 → resposta 404, banco `CLOSED`, esperado 50,
  contado 55, diferença +5; reenvio do A → 409 `CASH_CLOSED`, 0 lançamentos. Navegador: fechamento
  pela API do B → 404 (esperado 409).
- **GREEN (`3d1f2de` + achados da revisão):** `caixa-aparelhos.spec.ts` 8/8; navegador
  `fechamento-caixa.spec.ts` (dois contextos): B recusado (409, turno OPEN), A reenvia ou B transfere
  com supervisor, B fecha → 1 lançamento, esperado R$ 55,00, diferença 0, transferência com
  contado 55 e diferença 0 no banco.

## Problema 2 — venda offline antiga de kit que virou produto simples

- **Causa:** `soldCompositions` tratava "produto simples hoje e sem `kitComponents`" como simples e
  baixava o SKU principal, sem olhar o histórico.
- **Correção:** ausência de `kitComponents` (caixa antigo) → `statesDuring` (histórico de
  composições, ±12 h): uma composição só → baixa os itens e preserva o saldo do produto; nunca foi kit
  → o próprio produto; conversão/troca perto da hora → `KIT_VALIDATION_REQUIRED` (com `simpleNow`), e o
  gerente valida os itens ou "o próprio produto" (`kitResolutions[].simple`). Lista vazia = o caixa
  registrou produto simples.
- **RED:** integração `{soap: 50, towel: 50, product: 6}` (esperado 49/48/7); perto da conversão 201
  (esperado 409). Navegador: produto 7 → 5, itens intactos.
- **GREEN:** `conciliacao.spec.ts` 11/11 (inclui lista vazia e produto sempre simples);
  `kit-composition.spec.ts` 8/8; navegador `conciliacao.spec.ts` 2/2.

## Achado extra — backup de antes da atualização

A loja piloto já tem um backup "antes-da-1.4.0" (de antes do piloto). Com a nova migração, o
`firstPreUpdateBackup` reaproveitaria esse backup em vez de guardar os dados do piloto (RED em
`instalador.test.mjs`). Agora o backup anota as atualizações pendentes e só é reaproveitado na mesma
atualização (`d67273a`). Desktop 13/13.

## Revisões (ECC)

- `database-reviewer`: impasse entre dois suprimentos num turno sem aparelho (reproduzido: 500);
  `claim` sem conferir o resultado; índices de FK. Corrigidos (trava exclusiva ao assumir, conferência
  da linha atualizada, índices).
- `typescript-reviewer`: turno sem aparelho fechado por outro aparelho (agora assumido ao abrir a
  tela); mensagem para tela antiga sem identificação; identificação sem `localStorage`; transferência
  sem resposta reenviada com outra contagem (contagem travada). Corrigidos com testes.

## Verificação

| Comando | Resultado |
|---|---|
| `npm run lint` | sem avisos |
| `npm run typecheck` | sem erros |
| `npm test` | API 122, desktop 13 |
| `npm run build` | web e API compiladas |
| `npm run test:integration` | 14 arquivos, 102 testes |
| `npm run test:e2e` | 29 passaram, 2 pulados (capturas do site, só com `CAPTURAS_SITE=1`) |

## Pendências no instalador Windows

O job do Windows no CI homologa o instalador gerado desta branch (instalação nova, atualização da
1.3.1, segunda abertura, restauração do backup de antes da atualização, reinstalação). Não cobertos
por automação: atualização sobre a 1.4.0 do piloto já instalada (backup novo "antes-da-1.4.0" com os
dados do piloto e migração `turno_por_aparelho`), dois computadores reais no mesmo terminal pela rede
da loja, e instalador sem assinatura digital (aviso do SmartScreen).
