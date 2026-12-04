-- Impressão digital do conteúdo de cada venda enviada pelo caixa. O id da venda é gerado no caixa e o
-- reenvio dela (fila offline, programa que fechou no meio) devolve a gravada; com a impressão digital,
-- o mesmo id chegando com outro conteúdo (outra aba, outro cupom) é recusado em vez de "já registrado".
-- Coluna nula: as vendas anteriores não têm a impressão e continuam aceitando o reenvio como antes.
ALTER TABLE "sales" ADD COLUMN "requestHash" TEXT;
