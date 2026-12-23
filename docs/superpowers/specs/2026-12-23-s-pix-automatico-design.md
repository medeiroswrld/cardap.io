# S — Pix que confirma sozinho

Data: 23/12/2026 · Branch: `melhorias/pix-automatico` · **Aprovado pelo usuário em 23/12/2026**

## Por que

Hoje o Pix pelo cardápio usa a chave fixa do restaurante. O cliente paga, manda o comprovante no WhatsApp, alguém abre o app do banco, confere e clica em "Pix recebido". No pico isso segura a cozinha, depende de uma pessoa e aceita comprovante falso. O objetivo é o Pix cair e o pedido andar sem ninguém clicar.

## Decisões do usuário

- **19/12/2026:** fazer depois do iFood. Cada restaurante liga a própria conta, cada pedido gera um QR com o valor certo e o aviso do provedor tira o pedido de "Aguardando pagamento" sem clique.
- **23/12/2026:** estudar os provedores, mostrar um desenho curto e só programar depois do OK.
- **23/12/2026 (aprovação):** "Pode construir. Na verdade, tem que ter mais opção além do Mercado Pago, né? [...] às vezes usa o próprio banco, tipo no Nubank. Daí não tem muito o que fazer, a não ser que a gente coloque o Open Finance". Ou seja: construir com o Mercado Pago agora, com uma base que aceite outro provedor, e tratar "receber direto no meu banco" como a segunda opção.

## Provedores comparados

| | Taxa por Pix | Em R$ 50 | Como o restaurante liga | Aprovação antes de usar | Aviso de pagamento |
|---|---|---|---|---|---|
| **Mercado Pago (recomendado)** | 0,99% | R$ 0,50 | Um botão: entra na própria conta e autoriza | Nenhuma exigência encontrada | Assinado (HMAC-SHA256) |
| Efí | 1,19% | R$ 0,60 | Cria uma aplicação e nos entrega chave e certificado | Só no caminho de parceiro, que é restrito | Exige servidor com certificado próprio (mTLS) |
| PagBank | 1,89% | R$ 0,95 | Um botão, igual ao Mercado Pago | Homologação obrigatória | Assinado |
| Asaas | R$ 2,15 fixos | R$ 2,15 | Copia a chave de API, que o Asaas manda não entregar a terceiros | Nenhuma exigência encontrada | Token fixo no cabeçalho |

O dinheiro cai direto na conta do restaurante e a taxa sai dela. O Fome Play não cobra nem recebe nada. A taxa do Mercado Pago veio da busca nas páginas dele (a leitura direta foi recusada); a da conta de cada restaurante aparece em "Seu negócio → Custos".

## Mais de uma opção de recebimento

| Opção | Quem confirma | Para quem | Situação |
|---|---|---|---|
| Mercado Pago | O sistema | Quem tem ou abre uma conta no Mercado Pago (dá para transferir para o Nubank depois) | Nesta entrega |
| Chave Pix de qualquer banco | O restaurante, à mão | Nubank, Itaú, Caixa, qualquer um | Já existe e continua |
| Direto no banco do restaurante, por Open Finance | O sistema | Nubank e outros bancos, sem conta nova | Segunda etapa: depende de preço e contrato |

Não encontrei API oficial do Nubank para um sistema receber e confirmar Pix (pesquisa de 23/12/2026, sem confirmação do Nubank). O caminho para qualquer banco é o Open Finance, no modo **iniciação de pagamento**: o cliente escolhe o banco dele, informa o CPF, aprova no app do banco e o dinheiro cai direto na conta do restaurante; o provedor avisa o Fome Play.

> **Correção.** Em 19/12 o Open Finance foi descartado olhando só o modo de leitura de extrato, que atrasa até um dia. A iniciação de pagamento é outro modo e serve para o checkout.

O que muda em relação ao QR: o cliente tem mais passos (banco, CPF, aprovação) e quem contrata e paga o provedor é o Fome Play, não o restaurante.

| Provedor | Recebe em qualquer banco | Preço | Observação |
|---|---|---|---|
| **Efí (primeira a consultar)** | Sim, por chave Pix ou conta | Não publicado para Open Finance | Contratação pelo site, ambiente de teste aberto, tem devolução na API |
| Pluggy | Sim, por agência e conta | A partir de R$ 500 por mês | Aviso assinado; pagamentos liberados pelo comercial |
| Iniciador | Sim, segundo o site | Sob consulta | Documentação fechada |
| Belvo | Sim, por chave Pix | R$ 1.500 por mês | O plano inicial exclui o nosso segmento |

**Perguntar à Efí antes de construir:** (1) quanto custa um pagamento por Open Finance; (2) se uma conta só do Fome Play pode iniciar pagamentos para contas de muitos restaurantes em outros bancos; (3) se a devolução funciona quando o dinheiro foi para outro banco.

A base desta entrega já guarda qual provedor cada restaurante usa e isola tudo o que é do Mercado Pago num módulo. O segundo provedor entra com um módulo novo, a tela de escolha do banco e uma coluna para o endereço de aprovação; confirmação, prazo, cancelamento, devolução e painel são os mesmos.

## Como funciona

**Dono, em Configurações → Pix pelo cardápio.** Botão "Conectar Mercado Pago" → tela do Mercado Pago → autoriza → volta conectado. "Desconectar" desfaz. A chave fixa continua abaixo, para quem não conectar.

**Cliente.** A tela do pedido mostra "Copiar código Pix" como botão principal, o QR e o tempo que falta. Quando o Pix cai, a tela muda sozinha para "Pagamento confirmado". Sem comprovante.

**Painel.** O pedido espera em "Aguardando pagamento" sem tocar. Quando o Pix cai, ele entra em "Recebido", toca e imprime. Pago vale como aceito, também para quem aceita pedidos à mão, igual ao clique em "Pix recebido" de hoje.

**Sem conta conectada**, tudo continua como hoje, com a chave fixa e o clique em "Pix recebido".

## O que acontece com o dinheiro

| Situação | O que o sistema faz |
|---|---|
| Pagou no prazo | Confirma sozinho, uma vez só, mesmo com aviso repetido |
| Não pagou em 30 minutos | Cancela o pedido ("Pix não pago em 30 minutos") e o QR para de funcionar |
| Restaurante cancela antes do pagamento | Cancela também a cobrança no Mercado Pago |
| Restaurante cancela depois do pagamento | O cancelamento vira "Cancelar e devolver R$ X" e devolve o valor inteiro a quem pagou |
| Pagou no instante do cancelamento | O pedido não volta. O cartão mostra "Pago depois de cancelado" com o botão "Devolver Pix" |
| Valor diferente do pedido | Não confirma. O cartão mostra "Valor diferente: conferir" |
| Devolução recusada (conta sem saldo) | O cartão continua marcado e pede para devolver pelo app do Mercado Pago |
| Aviso perdido | O Fome Play pergunta ao Mercado Pago enquanto o cliente ou o painel estiver aberto |
| Mercado Pago fora do ar | Usa a chave fixa, se houver, com confirmação à mão; senão o cliente pode tentar de novo |
| Autorização perdida (senha trocada, app removido) | O painel avisa "Reconecte o Mercado Pago"; os próximos pedidos usam a chave fixa ou o Pix na entrega |

30 minutos é o menor prazo que o Mercado Pago aceita para um Pix. Devolução parcial fica no app do Mercado Pago.

## Por dentro

- **Migração 030 (aplicada à mão):** conexão por restaurante (provedor, conta e tokens lacrados, só o servidor lê) e cobrança por pedido (código no provedor, valor, prazo). A situação do Pix fica numa coluna do pedido (`orders.pix_state`), que é o que o painel lê. `place_guest_order` e `restaurant_pix_enabled` passam a considerar a conexão. Nenhum dado bancário ou CPF de quem paga é guardado. Avisos recebidos não são guardados: confirmar duas vezes não muda nada, porque a função do banco só confirma uma vez.
- **Conexão:** OAuth com `state` de uso único e PKCE, amarrado ao dono logado. Tokens lacrados como os do iFood (`secret-box.ts`), com chave derivada do segredo do app. Renovação 30 dias antes de vencer (o token dura 180), pela rotina de 1 minuto que já existe. Restaurantes com a mesma conta do Mercado Pago dividem o token.
- **Cobrança:** o pedido nasce no banco e a cobrança é criada em seguida, com o valor do banco e o id do pedido como chave de repetição, para uma nova tentativa nunca gerar dois QR.
- **Rotina de conferência:** a rotina de 1 minuto, o painel aberto e a tela do cliente conferem as cobranças em aberto, vencem as de 30 minutos e repetem cancelamento ou devolução que falhou. Cancelar o pedido marca a cobrança dentro do banco, então nada se perde se o servidor cair no meio.
- **Confirmação:** o aviso só diz "olhe este pagamento". O servidor confere a assinatura, consulta o Mercado Pago com a conta do restaurante, compara valor e pedido, e só então chama uma função do banco que trava a linha e confirma apenas a partir de `aguardando_pagamento`. Assinatura inválida recebe 401 e não muda nada.
- **Clientes e cupons:** pedido ainda não pago deixa de contar em total gasto, número de pedidos e uso de cupom (hoje conta).
- **Plano:** Profissional, como o iFood. O Pix com chave fixa continua em todos.
- **API:** a de Orders, porque a de Payments aparece na documentação como "legacy". Tudo do Mercado Pago fica num módulo só (`src/lib/payments/`).

## Fora desta entrega

Cartão online, Pix gerado pelo entregador na porta, devolução parcial, pedidos de mesa e comissão do Fome Play por pedido (a API nova não tem esse campo; a antiga tem).

## A confirmar no teste, antes de ligar o primeiro restaurante

1. A API de Orders aceita a conta conectada do restaurante. Se não aceitar, uso a de Payments, com as mesmas telas e tabelas.
2. O aviso de uma conta conectada chega na URL do Fome Play. A documentação não diz com todas as letras; a rotina de conferência cobre se não chegar.
3. O Mercado Pago exige o e-mail de quem paga, e o cardápio não pede e-mail. A ideia é mandar um endereço técnico do Fome Play. Se ele recusar, a finalização pede o e-mail só de quem escolher esse Pix.

O teste roda no Brasa Burger, o cardápio de demonstração (ou em outro restaurante, com `MERCADOPAGO_TEST_RESTAURANT` na Vercel), com a conta de verdade do dono: um Pix barato, pago e devolvido.

Só esse restaurante liga também a conta de vendedor de teste do Mercado Pago. Os outros a recusam e nunca mandam os dados de teste: com eles, o Mercado Pago paga o Pix sozinho, e num restaurante de verdade isso seria comida de graça. Não dá para contar com ela no teste: há relatos de que ele autoriza a conta e depois recusa a cobrança com `invalid_users_involved`, porque a aplicação é de uma conta de verdade ([Pix pela API de Orders, no Brasil](https://github.com/allannvictor/inscricoes/blob/e39681062908a241f66ec263811254def15bdb24/docs/guias/mercado-pago-conectar.md), [a comparação que isolou a causa](https://github.com/movosend/movo/blob/8398d00c9c7772c883a7177d5184a5940f264e1d/docs/payments/mercadopago-spike/INVESTIGATION-2034.md)). A autorização é a mesma para as duas contas, porque a API de Orders recusa a credencial de teste do OAuth (`test_token`); quem diz que a conta é de teste é a própria conta (`GET /users/me`, marca `test_user`).

## O que só o usuário faz

1. Entrar na conta dele do Mercado Pago e autorizar a criação do app "Fome Play" (os termos são aceitos por ele).
2. Colar duas chaves na Vercel e fazer um Redeploy.
3. Rodar a migração 030 no SQL Editor do Supabase.

## Pronto quando

- Um pedido pago no teste sai sozinho de "Aguardando pagamento", toca e aparece em "Recebido".
- Aviso repetido não confirma duas vezes; aviso com assinatura inválida é recusado.
- Cada linha da tabela do dinheiro tem teste.
- Restaurante sem conta conectada continua no Pix de hoje.
- `test:online`, `test:database`, `test:observability`, `typecheck` e `lint` passam.
- Pagamento de teste em conta real, só no cardápio de demonstração, com a conta do dono e devolvido em seguida.

## Fontes

Mercado Pago: [Pix](https://www.mercadopago.com.br/developers/en/docs/checkout-api-orders/payment-integration/websites/pix), [autorização](https://www.mercadopago.com.br/developers/en/docs/security/oauth/creation), [cancelar e devolver](https://www.mercadopago.com.br/developers/en/docs/checkout-api-orders/payment-management/refunds-cancellations), [ir para produção](https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/go-to-production), [validação do aviso no SDK oficial](https://github.com/mercadopago/sdk-nodejs/blob/master/docs/webhooks.md), [taxas](https://www.mercadopago.com.br/ferramentas-para-vender/aceitar-pix). Efí: [tarifas](https://sejaefi.com.br/tarifas), [aviso](https://dev.efipay.com.br/docs/api-pix/webhooks). PagBank: [taxas](https://pagbank.com.br/para-seu-negocio/online/checkout), [homologação](https://developer.pagbank.com.br/docs/solicitar-homologacao.md). Open Finance: [Efí](https://sejaefi.com.br/open-finance), [API da Efí](https://dev.efipay.com.br/docs/api-open-finance/pagamentos-imediatos), [Pluggy](https://www.pluggy.ai/precos), [Belvo](https://belvo.com/pt-br/planos-precos/), [Iniciador](https://www.iniciador.com.br/produtos/pague-com-seu-banco). Asaas: [Pix](https://www.asaas.com/pix-asaas), [chaves de API](https://docs.asaas.com/docs/chaves-de-api.md).
