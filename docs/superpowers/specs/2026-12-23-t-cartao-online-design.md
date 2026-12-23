# T — Cartão pelo cardápio

Data: 23/12/2026 · Branch: `melhorias/pix-automatico` · Continua o subprojeto S (Pix que confirma sozinho)

## Por que

Pedido do usuário em 23/12/2026: "já que a gente tá fazendo tudo isso, se conseguir integrar o cartão de crédito já, ia ser ótimo também, né? Cartão de débito também." O cliente paga no cardápio e o pedido vai para a cozinha sem ninguém clicar, igual ao Pix. O entregador sai sem maquininha.

## O que dá para aceitar

| Forma | Pelo Mercado Pago, no site | Nesta entrega |
|---|---|---|
| Crédito Visa, Mastercard, Elo, Amex | Sim | Sim |
| Débito Visa e Mastercard | Não existe na lista pública de meios de pagamento do Brasil | Não |
| Débito virtual da Caixa (Elo) | Sim | Sim, é aceito junto |
| Saldo do Mercado Pago | Sim | Sim, vem junto |

## Caminhos comparados

| | Página do Mercado Pago (**escolhido**) | Formulário dentro do cardápio |
|---|---|---|
| Dados do cartão | Nunca passam pelo Fome Play | Digitados na nossa tela, em campos do Mercado Pago |
| Aproveita do Pix | Conta conectada, cobrança, aviso, cancelamento e devolução | Só a conta e o aviso |
| Trabalho a mais | Um endereço de pagamento | Chave pública de cada restaurante (todos conectam de novo), regras de segurança da página, verificação do banco (3DS) |
| Para o cliente | Sai do cardápio e volta | Não sai |

O cliente já conhece a página do Mercado Pago, que cuida de cartão salvo e da verificação do banco. O formulário próprio pode vir depois sem mexer no resto.

## Como funciona

**Dono, em Configurações → Mercado Pago.** Uma chave "Aceitar cartão pelo cardápio", desligada por padrão, só com a conta conectada e no plano Profissional. O texto diz antes de ligar: há taxa por venda, uma compra contestada no banco pode ser descontada da conta do restaurante, e as telas da equipe abertas desde antes do cartão precisam ser recarregadas (elas não conhecem esse pagamento).

**Cliente.** Escolhe "Cartão de crédito agora, pelo cardápio" e informa o e-mail (o Mercado Pago exige). A tela do pedido mostra "Pagar com cartão", que abre a página do Mercado Pago na mesma aba. Pago, ele volta para a tela do pedido, que se atualiza sozinha. Recusado, a tela oferece "Tentar outro cartão" e "Pagar com Pix" no mesmo pedido. "Pagar com Pix" também aparece antes, para quem mudou de ideia. Se a volta cair em outro navegador (o app do Mercado Pago abre o padrão do celular), que não pode ler o pedido, a tela diz onde continuar.

**Equipe.** Igual ao Pix automático: o pedido espera em "Aguardando pagamento" sem tocar; pago, entra em "Recebido", toca e imprime. Cancelar um pedido pago devolve o dinheiro ao cartão. O entregador lê "Cartão: já pago".

**Caixa.** As vendas aparecem em "Cartão pelo cardápio", com taxa estimada própria (enquanto o dono não informar, vale a da maquininha, e é ela que o campo mostra).

## Regras do dinheiro

Valem todas as do Pix automático (spec S). A mais, para o cartão:

| Caso | O que acontece |
|---|---|
| Cartão recusado dentro dos 30 minutos | O pedido continua de pé em `recusado`; o cliente escolhe outro cartão ou o Pix |
| Outro cartão ou Pix no lugar | A cobrança anterior é encerrada no Mercado Pago **antes** de criar a nova. Se ela foi paga nesse instante, o pedido é confirmado e nada novo é criado |
| Pix no lugar do cartão, e o Mercado Pago não gera o Pix | Entra a chave Pix fixa. Sem ela, o pedido volta para o cartão em `recusado`, para o cliente ter como pagar |
| Aviso atrasado de uma cobrança deixada para trás | Não mexe no pedido. Se ela aparecer paga, o valor volta inteiro para o cliente |
| Pagamento em análise no Mercado Pago | O pedido espera. Depois do prazo a equipe é chamada: confirma à mão ou cancela; se for aprovado depois de cancelado, o aviso de dinheiro a devolver aparece no quadro. Se ninguém mexer, a aprovação põe o pedido em "Recebido" mesmo horas depois, e a equipe ainda pode cancelar e devolver |
| Autorização perdida com uma cobrança cancelada em aberto | Ela espera o dono reconectar, porque ainda pode ser paga lá. Ao reconectar, tudo o que estava em aberto naquela conta é conferido na hora, e o dinheiro que tiver entrado aparece no quadro |
| Cartão recusado e, depois, autorização perdida | O cliente ainda pode ir para o Pix (chave fixa ou, sem ela, volta ao cartão), e o pedido fecha no fim do prazo |
| Passaram 30 minutos sem pagar | A cobrança é encerrada lá e o pedido, cancelado aqui. Tentar de novo não renova o prazo |
| O Mercado Pago não abriu o pagamento (3 tentativas) | O cliente é avisado e pode tentar de novo ou pagar com Pix. A chave Pix fixa nunca entra sozinha num pedido de cartão |
| Compra contestada pelo cliente no banco dele | O pedido não muda. O restaurante responde no app do Mercado Pago |

Uma parcela só. Boleto, Pix e crédito do Mercado Pago ficam fora da página do cartão.

Casos raros que ficam como estão:

- Uma cobrança deixada para trás aparece paga e o Mercado Pago recusa a devolução: cada aviso repetido por ele tenta de novo e o erro fica no log, mas a equipe não é avisada no quadro.
- Um Pix que o Mercado Pago aceita sem mandar o código e depois falha: o pedido é cancelado na hora, mesmo com prazo sobrando (já era assim na spec S).
- Um aviso antigo aplicado logo depois dos 30 minutos pode cancelar o pedido com a página nova ainda aberta: se ela for paga, o dinheiro a devolver aparece no quadro.

## Dados

- Ao Mercado Pago vão: número e valor do pedido, e-mail, nome e telefone do cliente (nome e telefone ajudam a aprovar) e o nome do restaurante para a fatura. Endereço e itens não vão.
- O e-mail fica só no servidor e é apagado quando o pagamento termina ou o pedido é cancelado. Número do cartão, validade e código nunca chegam ao Fome Play.
- A página de privacidade do restaurante passa a dizer isso.

## Estados e banco (migração 031, aplicada à mão depois da 030)

- `orders.payment_method` aceita `cartao_online`; `orders.pix_state` passa a valer para qualquer pagamento pelo cardápio e ganha `recusado`.
- `payment_connections.card_enabled`; `order_payments.payer_email` e `past_ids` (cobranças deixadas para trás); `qr_code` guarda o endereço da página quando é cartão; `restaurant_finance_settings.online_card_fee_percent`.
- O código vai ao ar antes: sem a 031, a chave não aparece e nada muda.

## A provar no ambiente de teste, antes do primeiro restaurante

1. A aplicação "Fome Play" (criada como Checkout Transparente) pode criar o pagamento hospedado com a autorização do restaurante.
2. Cartão aprovado, recusado e em análise chegam como descrito no guia, e o retorno automático funciona nos três.
3. O aviso chega assinado também para esse tipo de pagamento.

Se a primeira falhar, muda-se o produto da aplicação no painel; o código não muda.

## Fora desta entrega

Parcelamento, cartão salvo no Fome Play, formulário dentro do cardápio, trocar de Pix para cartão no mesmo pedido, pagamento de mesa e resposta a contestações.

Guias lidos em 23/12/2026: [criar pagamento](https://www.mercadopago.com.br/developers/en/reference/online-payments/checkout-pro/create-order/post), [estados](https://www.mercadopago.com.br/developers/en/docs/checkout-pro-orders/payment-management/status/order-status), [cancelar e devolver](https://www.mercadopago.com.br/developers/en/docs/checkout-pro-orders/refunds-cancellations).
