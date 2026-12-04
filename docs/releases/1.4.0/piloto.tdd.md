# Piloto 1.4.0: evidências de TDD

Origem: pedido de correção dos bloqueadores do primeiro piloto em loja (fechamento com sangria/suprimento sem
confirmação, venda durante o envio, conciliação de kits e pagamentos, homologação do instalador). Cada defeito
foi reproduzido por um teste que falhava (RED) antes da correção (GREEN), em commits separados na branch
`piloto-1.4.0`. Revisões feitas com os agentes `typescript-reviewer` e `database-reviewer` (ECC).

## Jornadas

1. Como operador, se a sangria ou o suprimento fica sem confirmação, quero resolvê-lo antes de fechar o turno,
   para a gaveta contar o lançamento uma única vez.
2. Como operador, depois de confirmar o pagamento, quero que a venda não mude nem se perca até a resposta,
   mesmo com Esc, outra aba, saída e volta ao caixa ou o programa fechando.
3. Como gerente, quero ver a divergência de um kit e validar os itens que saíram antes de mexer no estoque, e
   que o pagamento fique como foi cobrado no balcão.
4. Como suporte, quero instalar, atualizar uma loja 1.3.1 e voltar ao backup de antes da atualização com o
   mesmo instalador que vai para a loja, identificado pelo SHA-256.

## O que os testes garantem

| # | Garantia | Teste | Tipo | RED → GREEN |
|---|----------|-------|------|-------------|
| 1 | O turno não fecha com sangria/suprimento sem confirmação; resolvido pelo mesmo id (resposta perdida antes e depois de gravar), a gaveta conta 1 vez; o descarte libera sem lançar | `e2e/fechamento-caixa.spec.ts` | E2E + PostgreSQL | 4ca6790 → 3fbf7fc |
| 2 | Duas abas no mesmo caixa: o lançamento pendente de uma aparece na outra e não é trocado por um novo | `e2e/fechamento-caixa.spec.ts` | E2E | ab46d44 → f81c126 |
| 3 | Esc, bipe, Delete e F5 não mudam nem cancelam a venda em envio; id, total, 1 venda e baixa de 1 conferidos no banco | `e2e/venda-em-envio.spec.ts` | E2E + PostgreSQL | e3adbbe → ef1f57b |
| 4 | A outra aba vê o cupom travado e não finaliza; voltar ao caixa mantém a trava; a venda em envio (oculta da lista) segura o fechamento; F5 travado enquanto confere a venda anterior | `e2e/venda-em-envio.spec.ts` | E2E | e3adbbe/f9bfe2c → ef1f57b |
| 5 | Conferência sem resposta do servidor com o cupom em envio libera o cupom em vez de deixar finalizar de novo | `e2e/venda-em-envio.spec.ts` | E2E | ab46d44 → f81c126 |
| 6 | O mesmo id de venda com outro conteúdo é recusado (409 SALE_ID_CONFLICT); o reenvio idêntico devolve a gravada; envio simultâneo grava uma | `test/integration/caixa.spec.ts`, `sale-fingerprint.spec.ts` | integração + unidade | e3adbbe → ef1f57b, bdcc020 |
| 7 | Kit sem composição confirmada pede validação (KIT_VALIDATION_REQUIRED); só o validado sai do estoque; validação só para o kit que precisa | `test/integration/conciliacao.spec.ts`, `e2e/conciliacao.spec.ts` | integração + E2E | 8c2399a/5ae9668 → 97457c3, f81c126 |
| 8 | Venda antiga sem composição baixa a vigente na hora da venda; perto de uma troca pede validação; item de kit não vira kit | `test/integration/conciliacao.spec.ts` | integração | 8c2399a → 97457c3, bdcc020 |
| 9 | Forma de pagamento alterada depois da venda: valor, troco e natureza do balcão; caixa antigo com regra explícita; forma excluída explicada e recuperável | `test/integration/conciliacao.spec.ts` | integração | 8c2399a → 97457c3 |
| 10 | Backup de antes da atualização listado e reaproveitado; restauração pela verificação; lockfile do instalador fixo | `apps/desktop/test/instalador.test.mjs` | unidade | 5f2a168 → f81c126 |
| 11 | Backup de versão sem caixa restaura as formas de pagamento e categorias de despesa de fábrica | `test/integration/backup.spec.ts` | integração | RED rodado na homologação, commitado junto com a correção → f81c126 |
| 12 | Instalador: instalação nova, atualização da 1.3.1 com backup conferido, segunda abertura, restauração do backup de antes da atualização (dados, login, auditoria) e reinstalação | job `windows` do CI | instalador real | execução 47362316165 |

## Resultados

- Local: lint e typecheck limpos; unidade 117 (API) + 12 (desktop); integração 13 arquivos, 90 testes; E2E 25
  passaram (2 pulados: capturas do site).
- CI, execução 47362316165 (commit a69c0ef): os quatro jobs verdes, com um teste E2E (duas abas no mesmo cupom)
  instável: o teste agia na aba de trás, onde o navegador pausa animações e foco. Corrigido para agir na aba da
  frente, com esperas limitadas; 30 de 30 em repetição local.
- CI, execução 47366021098 (commit a05fb57, o homologado): os quatro jobs verdes, nenhum teste instável (E2E 25
  de 25). Instalação nova, atualização da 1.3.1 com backup conferido (20 registros), segunda abertura,
  restauração do backup de antes da atualização (dados, login, auditoria) e reinstalação por cima: OK.
  Instalador homologado (artefato `instalador-windows` dessa execução): `VL-Estoque-Setup-1.4.0.exe`,
  SHA-256 `c0e6a8999a8888e97a85ccc72ffc9e5838aaed5d70dafa928dfdb31f8274ecfa`.
- As dependências do instalador são fixadas pelo package-lock.json da raiz (o mesmo conteúdo a cada geração),
  mas o .exe não é idêntico byte a byte entre gerações (datas gravadas pelo empacotador): o arquivo entregue é
  identificado pelo SHA-256 acima, e não por uma nova geração.

## Lacunas conhecidas

- O instalador não é assinado digitalmente (sem certificado de código); o Windows SmartScreen pode avisar.
- A instalação por cima de um 1.3.1 instalado (programa antigo) não foi testada: não há instalador 1.3.1
  publicado. Testada a atualização dos dados de uma loja 1.3.1 com o instalador novo, e a reinstalação por cima.
- Achados baixos das revisões aceitos: reenvio simultâneo de sangria com token de supervisor de uso único se
  resolve no reenvio seguinte; o registro da forma de pagamento da venda offline vem do caixa (as diferenças vão
  para a auditoria).
