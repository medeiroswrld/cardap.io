# S — Pix que confirma sozinho (Mercado Pago)

Data: 23/12/2026 · Branch: `melhorias/pix-automatico` · **Aguardando aprovação do usuário**

## Por que

Hoje o Pix pelo cardápio usa a chave fixa do restaurante. O cliente paga, manda o comprovante no WhatsApp, alguém abre o app do banco, confere e clica em "Pix recebido". No pico isso segura a cozinha, depende de uma pessoa e aceita comprovante falso. O objetivo é o Pix cair e o pedido andar sem ninguém clicar.

## Decisões do usuário

- **19/12/2026:** fazer depois do iFood. Cada restaurante liga a própria conta, cada pedido gera um QR com o valor certo e o aviso do provedor tira o pedido de "Aguardando pagamento" sem clique.
- **23/12/2026:** estudar os provedores, mostrar um desenho curto e só programar depois do OK.

## Provedores comparados

| | Taxa por Pix | Em R$ 50 | Como o restaurante liga | Aprovação antes de usar | Aviso de pagamento |
|---|---|---|---|---|---|
| **Mercado Pago (recomendado)** | 0,99% | R$ 0,50 | Um botão: entra na própria conta e autoriza | Nenhuma exigência encontrada | Assinado (HMAC-SHA256) |
| Efí | 1,19% | R$ 0,60 | Cria uma aplicação e nos entrega chave e certificado | Só no caminho de parceiro, que é restrito | Exige servidor com certificado próprio (mTLS) |
| PagBank | 1,89% | R$ 0,95 | Um botão, igual ao Mercado Pago | Homologação obrigatória | Assinado |
| Asaas | R$ 2,15 fixos | R$ 2,15 | Copia a chave de API, que o Asaas manda não entregar a terceiros | Nenhuma exigência encontrada | Token fixo no cabeçalho |

O dinheiro cai direto na conta do restaurante e a taxa sai dela. O Fome Play não cobra nem recebe nada. A taxa do Mercado Pago veio da busca nas páginas dele (a leitura direta foi recusada); a da conta de cada restaurante aparece em "Seu negócio → Custos".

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

- **Migração 030 (aplicada à mão):** conexão por restaurante (tokens lacrados, só o servidor lê), pagamento por pedido (código no provedor, valor, prazo, situação) e avisos recebidos, para não processar duas vezes. `place_guest_order` e `restaurant_pix_enabled` passam a considerar a conexão. Nenhum dado bancário ou CPF de quem paga é guardado.
- **Conexão:** OAuth com `state` de uso único e PKCE, amarrado ao dono logado. Tokens lacrados como os do iFood (`secret-box.ts`), com chave derivada do segredo do app. Renovação por uma rotina diária na Vercel, como a que já existe.
- **Cobrança:** o pedido nasce no banco e a cobrança é criada em seguida, com o valor do banco e o id do pedido como chave de repetição, para uma nova tentativa nunca gerar dois QR.
- **Confirmação:** o aviso só diz "olhe este pagamento". O servidor confere a assinatura, consulta o Mercado Pago com a conta do restaurante, compara valor e pedido, e só então chama uma função do banco que trava a linha e confirma apenas a partir de `aguardando_pagamento`. Assinatura inválida recebe 401 e não muda nada.
- **Clientes e cupons:** pedido ainda não pago deixa de contar em total gasto, número de pedidos e uso de cupom (hoje conta).
- **Plano:** Profissional, como o iFood. O Pix com chave fixa continua em todos.
- **API:** a de Orders, porque a de Payments aparece na documentação como "legacy". Tudo do Mercado Pago fica num módulo só (`src/lib/payments/`).

## Fora desta entrega

Cartão online, Pix gerado pelo entregador na porta, devolução parcial, pedidos de mesa e comissão do Fome Play por pedido (a API nova não tem esse campo; a antiga tem).

## A confirmar no ambiente de teste, antes do resto

1. A API de Orders aceita a conta conectada do restaurante. Se não aceitar, uso a de Payments, com as mesmas telas e tabelas.
2. O aviso de uma conta conectada chega na URL do Fome Play. A documentação não diz com todas as letras; a consulta direta cobre se não chegar.
3. O Mercado Pago exige o e-mail de quem paga, e o cardápio não pede e-mail. A ideia é mandar um endereço técnico do Fome Play. Se ele recusar, a finalização pede o e-mail só de quem escolher esse Pix.

## O que só o usuário faz

1. Entrar na conta dele do Mercado Pago e autorizar a criação do app "Fome Play" (os termos são aceitos por ele).
2. Colar três chaves na Vercel e fazer um Redeploy.
3. Rodar a migração 030 no SQL Editor do Supabase.

## Pronto quando

- Um pedido pago no ambiente de teste do Mercado Pago sai sozinho de "Aguardando pagamento", toca e aparece em "Recebido".
- Aviso repetido não confirma duas vezes; aviso com assinatura inválida é recusado.
- Cada linha da tabela do dinheiro tem teste.
- Restaurante sem conta conectada continua no Pix de hoje.
- `test:online`, `test:database`, `test:observability`, `typecheck` e `lint` passam.
- Nenhum pagamento de teste em conta real.

## Fontes

Mercado Pago: [Pix](https://www.mercadopago.com.br/developers/en/docs/checkout-api-orders/payment-integration/websites/pix), [autorização](https://www.mercadopago.com.br/developers/en/docs/security/oauth/creation), [cancelar e devolver](https://www.mercadopago.com.br/developers/en/docs/checkout-api-orders/payment-management/refunds-cancellations), [ir para produção](https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/go-to-production), [validação do aviso no SDK oficial](https://github.com/mercadopago/sdk-nodejs/blob/master/docs/webhooks.md), [taxas](https://www.mercadopago.com.br/ferramentas-para-vender/aceitar-pix). Efí: [tarifas](https://sejaefi.com.br/tarifas), [aviso](https://dev.efipay.com.br/docs/api-pix/webhooks). PagBank: [taxas](https://pagbank.com.br/para-seu-negocio/online/checkout), [homologação](https://developer.pagbank.com.br/docs/solicitar-homologacao.md). Asaas: [Pix](https://www.asaas.com/pix-asaas), [chaves de API](https://docs.asaas.com/docs/chaves-de-api.md).
