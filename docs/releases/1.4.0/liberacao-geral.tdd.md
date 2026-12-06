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

## Achados da revisão final (turno compartilhado entre aparelhos)

**Outro aparelho ainda movimentava a gaveta (alta).** Devolução em dinheiro e recebimento de fiado em
dinheiro não conferiam o aparelho do turno: RED em `caixa-aparelhos.spec.ts` (o aparelho B gravou uma
devolução de R$ 20,00 em dinheiro num turno do A: 201). Agora passam pela mesma regra da sangria
(`CashService.assertDrawerHolder` antes do supervisor e `lockDrawer` com o caixa travado; turno sem
aparelho é assumido por quem lança). O que não mexe na gaveta (vale-troca, estorno, fiado no PIX)
segue em qualquer aparelho. Na tela do outro aparelho, a opção de dinheiro some e o motivo aparece.
GREEN: integração 3 testes novos (recusa antes do supervisor, gaveta e fiado intactos; transferência
muda quem pode; turno antigo assumido); navegador com dois contextos: B não vê "Dinheiro", devolve em
vale, esperado da gaveta continua R$ 55,49.

**Campo travado na transferência (média).** Envio sem resposta + gaveta alterada antes do reenvio: a
tela pedia nova contagem mas o campo seguia somente leitura. RED no navegador (`toBeEditable`:
`readOnly`). Como o servidor confere a repetição antes do `CASH_CHANGED`, essa recusa garante que nada
foi gravado; a tela libera o campo com um id novo. GREEN: recontagem de R$ 55,00 transferida, uma
transferência só no banco, turno com o aparelho B.

**Troco do fiado em outra forma (configuração).** Um PIX marcado com "Dá troco" recebia R$ 15,00 para
quitar R$ 10,00 com R$ 5,00 de troco: RED em `caixa-aparelhos.spec.ts` (201). O fechamento só conta no
esperado o fiado recebido em dinheiro, então o troco saía da gaveta sem aparecer (falta de R$ 5,00) e
sem passar pela regra do aparelho. Agora o troco do fiado é só em dinheiro, na API (400) e na tela (o
campo "Valor entregue" só aparece no dinheiro; RED no navegador com o PIX: o campo aparecia). GREEN:
o PIX exato passa; dinheiro com R$ 15,00 dá R$ 5,00 de troco e o esperado sobe R$ 10,00. Na venda,
"Dá troco" em outra forma segue valendo: lá o troco é descontado do dinheiro no fechamento.

Fora do escopo, de propósito: **cancelar venda em dinheiro** também tira do esperado, mas é feito
também pela tela de vendas do escritório; não foi restringido ao aparelho do turno.

## Revisões (ECC)

- `database-reviewer`: impasse entre dois suprimentos num turno sem aparelho (reproduzido: 500);
  `claim` sem conferir o resultado; índices de FK. Corrigidos (trava exclusiva ao assumir, conferência
  da linha atualizada, índices).
- `typescript-reviewer`: turno sem aparelho fechado por outro aparelho (agora assumido ao abrir a
  tela); mensagem para tela antiga sem identificação; identificação sem `localStorage`; transferência
  sem resposta reenviada com outra contagem (contagem travada). Corrigidos com testes.
- Revisão final (pós-venda na gaveta): `database-reviewer` sem defeitos (ordem das travas e
  modos conferidos); `typescript-reviewer` sem defeitos, um ajuste aplicado (devolução aberta em
  dinheiro quando o turno muda de aparelho volta para vale ou estorno).

## Verificação

| Comando | Resultado |
|---|---|
| `npm run lint` | sem avisos |
| `npm run typecheck` | sem erros |
| `npm test` | API 122, desktop 13 |
| `npm run build` | web e API compiladas |
| `npm run test:integration` | 14 arquivos, 106 testes |
| `npm run test:e2e` | 32 passaram, 2 pulados (capturas do site, só com `CAPTURAS_SITE=1`) |

## Homologação do instalador Windows

CI 47537695984 (commit `508056c`), todos os jobs verdes. Instalador homologado
`VL-Estoque-Setup-1.4.0.exe`, SHA-256 `3cb9ad795106558d057674b3e6a8ee611c97137aa36fb38fb4be14faf75bd354`.

- Instalação nova, atualização da 1.3.1, segunda abertura, restauração e reinstalação: OK (16 migrações).
- **Atualização sobre a 1.4.0 do piloto:** o instalador que foi para a loja (SHA-256 `b2e52db8…`,
  conferido) atualizou a loja da 1.3.1 e trabalhou nela pelo próprio programa (`loja-piloto.mjs`):
  2 vendas, suprimento, um turno fechado e outro aberto, backup "antes-da-1.4.0" de 20 registros. O
  instalador novo foi por cima: backup novo de 62 registros (não o do piloto), o do piloto continua
  lá, dados iguais, migração aplicada; restaurado, o backup novo volta a loja como estava no piloto e
  a dona entra com a auditoria íntegra.

Ainda fora da automação: dois computadores reais no mesmo terminal pela rede da loja, a
transferência feita por um gerente de verdade e o aviso do SmartScreen (instalador sem assinatura).
