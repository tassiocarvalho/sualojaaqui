# Novidades do V&L Estoque

Cada versão do sistema, da mais nova para a mais antiga. A versão instalada aparece em **Configurações › Sobre o sistema**.

## 1.4.0 — em preparação

### Novidades
- **Clientes e CPF na venda**, com formas de pagamento configuráveis.
- **Compras e contas a pagar:** fornecedores, nota de entrada pelo XML da NF-e, custo médio e importação de produtos por planilha.
- **Pós-venda no caixa:** troca e devolução, vale-troca, fiado e recebimento do fiado.
- **Etiqueta de balança** (peso ou preço na etiqueta) e **kits / combos**.
- **Financeiro:** fluxo de caixa e resultado do mês.
- **Visual novo:** menu lateral claro e recolhível, barra superior, busca rápida (Ctrl+K) e frente de caixa repaginada.
- **Venda sem internet:** a fila offline mostra o motivo de cada venda pendente e permite reenviar ou descartar.
- **Arquivo para o suporte:** em Configurações › Sobre o sistema (ou Ctrl+Shift+L), o sistema junta as informações de que o suporte precisa num arquivo, sem senhas.
- Todo erro inesperado mostra um **código** (ex.: `ERR-7K2Q9F`) para informar ao suporte.

### Segurança
- **Backup criptografado** no Google Drive, aberto só com a **chave de recuperação** (Ctrl+Shift+K mostra a chave).
- Senhas e chaves do sistema guardadas com a proteção do Windows.
- **Auditoria à prova de adulteração:** o sistema avisa se algum registro for alterado ou apagado por fora.
- Acesso pelo celular com **HTTPS** na rede da loja.

### Correções importantes
- **Restauração do backup num computador novo:** depois de restaurar, abrir o caixa ou vender dava "Registro duplicado". Corrigido, e a restauração ficou mais rápida.
- **Dois caixas ao mesmo tempo:** a mesma venda não pode mais ser devolvida duas vezes, cancelada e devolvida juntas, nem ficar fora do fechamento do caixa. O limite do fiado não estoura mais com compras simultâneas.
- **Nota de entrada:** salvar a nota enquanto ela era lançada podia dar entrada com os itens antigos.
- **Solicitações de pedido** duplicadas para o mesmo produto, **configurações** que se perdiam ao salvar ao mesmo tempo e **produto virando kit** com estoque próprio.
- **Integração com PDV externo:** uma venda com um item errado não baixa mais os outros itens.
- **Vendas feitas sem internet:** entram mesmo que o caixa tenha sido fechado em outro computador nesse meio-tempo (o relatório do caixa mostra à parte o que chegou depois e, separadas, as vendas com horário fora do turno), ficam no nome de quem vendeu mesmo que outra pessoa esteja logada no envio, e um kit alterado depois da venda dá baixa pelos itens que realmente saíram — desde que o kit tenha tido aquela composição (o sistema guarda o histórico de cada kit).
- **Mesmo caixa em dois computadores:** o turno fica com o computador que o abriu, e só ele faz sangria, suprimento, devolução e recebimento de fiado em dinheiro e o fechamento. Antes, outro computador com o mesmo nome de terminal fechava o turno sem saber de um suprimento sem confirmação, e a gaveta ficava com sobra. Se o computador do turno travar, o turno é **transferido** com a gaveta contada e a autorização do gerente; se o envio da transferência ficar sem resposta e a gaveta mudar antes do reenvio, a tela pede uma nova contagem no mesmo diálogo.
- **Troco do fiado só em dinheiro:** uma forma como o PIX marcada com "Dá troco" aceitava valor a mais no recebimento do fiado, e o troco saía da gaveta sem entrar no dinheiro esperado (o fechamento acusava falta). Agora, no fiado, as outras formas recebem o valor exato.
- **Kit que virou produto simples:** a venda feita sem internet num caixa antigo baixa os itens que o kit tinha na hora da venda, sem mexer no saldo do produto; perto da mudança, o gerente confere (inclusive "o próprio produto") antes de o estoque mexer.
- **Fechamento por outro operador:** fechava, mas mostrava "Caixa não encontrado".
- **Atualização sobre a 1.4.0 do piloto:** o backup de antes da atualização agora é sempre dos dados de agora (antes, podia reaproveitar o de antes do piloto).
- **Fila de envio:** descartar um registro confere antes se ele já chegou ao sistema e, se não chegou, o sistema recusa esse envio se ele aparecer depois; duas abas abertas não atrapalham o envio uma da outra.
- **Atualização de quem usa a 1.3.1:** testada automaticamente, inclusive no Windows, com o banco no formato daquela versão.
- **Relatórios:** taxas, prazos e custos de perdas ficam gravados em cada lançamento — mudar o cadastro depois não altera o histórico. Entregas parciais mostram quanto falta receber.
- **Backup de uma versão anterior:** restaurado nesta versão, volta com o histórico de entregas, taxas e custos reconstruído.
- Venda com muitos itens até 10 vezes mais rápida, e o caixa não fica esperando sem limite quando a rede cai: em 15 segundos a venda vai para a fila offline.
- Atualização de componentes com falhas de segurança conhecidas.

## 1.3.1 — 16/10/2026
- Manual de uso detalhado.

## 1.3.0 — 16/10/2026
- LGPD (termo de uso e dados pessoais) e recuperação de senha por e-mail.

## 1.2.0 — 16/10/2026
- Primeiro acesso guiado e manual de uso.
